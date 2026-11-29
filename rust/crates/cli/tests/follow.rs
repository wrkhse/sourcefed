//! Runs the built binary against a real state directory and the system clock.

use std::collections::HashSet;
#[cfg(unix)]
use std::collections::VecDeque;
use std::io::{BufRead, BufReader, ErrorKind, Read, Write};
use std::iter;
#[cfg(test)]
#[cfg(unix)]
use std::os::unix::fs::FileTypeExt;
#[cfg(test)]
#[cfg(unix)]
use std::os::unix::fs::MetadataExt;
#[cfg(unix)]
use std::os::unix::net::{UnixListener, UnixStream};
#[cfg(unix)]
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, ChildStdout, Command, ExitStatus, Stdio};
#[cfg(unix)]
use std::sync::Arc;
#[cfg(unix)]
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{self, Receiver, RecvTimeoutError};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

use serde_json::{Value, json};
use sourcefed_cli::MAX_JOB_LEN;
#[cfg(unix)]
use sourcefed_core::{EventId, MonitorId, PositionKey, SourceName, Store};

/// One poll takes a second; leave room for a slow CI runner.
const SHORT_WAIT: Duration = Duration::from_secs(5);
/// The second run prints several events, so it gets a longer bound.
const LONG_WAIT: Duration = Duration::from_secs(30);

/// Owns a spawned child so every path reaps it: on drop the child is killed
/// (errors ignored) and waited on (errors ignored), even if the test panics.
struct ChildGuard(Child);

impl ChildGuard {
    #[cfg(test)]
    const fn stdin(&mut self) -> Option<ChildStdin> {
        self.0.stdin.take()
    }

    #[cfg(test)]
    const fn stdout(&mut self) -> Option<ChildStdout> {
        self.0.stdout.take()
    }

    #[cfg(test)]
    fn wait(&mut self) -> std::io::Result<ExitStatus> {
        self.0.wait()
    }

    /// Waits for the child, killing it if it is still alive at `deadline`.
    #[cfg(test)]
    fn wait_bounded(&mut self, deadline: Instant) -> ExitStatus {
        loop {
            if let Some(status) = self.0.try_wait().unwrap() {
                return status;
            }

            let remaining = deadline.saturating_duration_since(Instant::now());
            if remaining.is_zero() {
                let _ = self.0.kill();
                return self.wait().unwrap();
            }

            thread::sleep(remaining.min(Duration::from_millis(50)));
        }
    }

    /// Reads stderr to EOF; call only after the child has exited.
    #[cfg(test)]
    fn stderr_text(&mut self) -> String {
        let mut text = String::new();

        self.0
            .stderr
            .take()
            .unwrap()
            .read_to_string(&mut text)
            .unwrap();

        text
    }
}

impl Drop for ChildGuard {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

/// Owns the line receiver together with the reader thread's handle.
///
/// On a panic path the `JoinHandle` is dropped, which detaches the thread;
/// the `ChildGuard` then kills the child, so the reader sees EOF and exits
/// instead of being left running.
struct LineEvents {
    rx: Receiver<String>,
    handle: JoinHandle<()>,
}

impl LineEvents {
    /// Joins the reader once it has finished, or leaves it detached if it is
    /// still running at `deadline`.
    #[cfg(test)]
    fn join_bounded(self, deadline: Instant) {
        loop {
            if self.handle.is_finished() {
                self.handle.join().unwrap();
                return;
            }

            let remaining = deadline.saturating_duration_since(Instant::now());
            if remaining.is_zero() {
                // Dropping the handle detaches the reader thread.
                return;
            }

            thread::sleep(remaining.min(Duration::from_millis(50)));
        }
    }
}

/// Reads a child's stdout on a thread, returning the receiver and the thread's
/// handle wrapped in a `LineEvents`. The sender drops at EOF (or on a read
/// error), which the receiver observes as a disconnect: the end of the stream.
#[cfg(test)]
fn line_receiver(reader: impl BufRead + Send + 'static) -> LineEvents {
    let (tx, rx) = mpsc::channel();

    let handle = thread::spawn(move || {
        for line in reader.lines() {
            let Ok(line) = line else {
                break;
            };

            if tx.send(line).is_err() {
                break;
            }
        }
    });

    LineEvents { rx, handle }
}

/// Receives one line before `deadline`, failing fast instead of blocking.
#[cfg(test)]
fn recv_line(rx: &Receiver<String>, deadline: Instant, description: &str) -> String {
    let timeout = deadline.saturating_duration_since(Instant::now());

    match rx.recv_timeout(timeout) {
        Ok(line) => line,
        Err(RecvTimeoutError::Timeout) => {
            panic!("timed out waiting for {description} within {timeout:?}");
        }
        Err(RecvTimeoutError::Disconnected) => {
            panic!("stdout closed before {description} arrived");
        }
    }
}

/// Collects event IDs until the stream ends, failing fast if `deadline` passes.
#[cfg(test)]
fn remaining_ids(rx: &Receiver<String>, deadline: Instant) -> Vec<String> {
    let mut ids = Vec::new();

    loop {
        let timeout = deadline.saturating_duration_since(Instant::now());

        if timeout.is_zero() {
            break;
        }

        match rx.recv_timeout(timeout) {
            Ok(line) => {
                let event: Value = serde_json::from_str(&line).unwrap();
                ids.push(event["id"].as_str().unwrap().to_owned());
            }
            Err(RecvTimeoutError::Timeout) => {
                panic!("timed out draining events before {deadline:?}");
            }
            Err(RecvTimeoutError::Disconnected) => {
                break;
            }
        }
    }

    ids
}

/// Joins a helper thread before `deadline`, so a stuck daemon fails its test.
#[cfg(test)]
#[cfg(unix)]
fn join_bounded<T: Send + 'static>(handle: JoinHandle<T>, deadline: Instant) -> T {
    loop {
        if handle.is_finished() {
            return handle.join().unwrap();
        }

        let remaining = deadline.saturating_duration_since(Instant::now());

        assert!(
            !remaining.is_zero(),
            "helper thread did not finish by {deadline:?}"
        );

        thread::sleep(remaining.min(Duration::from_millis(50)));
    }
}

/// A tack daemon on a temporary Unix socket.
#[cfg(test)]
#[cfg(unix)]
struct FakeDaemon {
    listener: UnixListener,
    socket: PathBuf,
    _dir: tempfile::TempDir,
}

#[cfg(test)]
#[cfg(unix)]
impl FakeDaemon {
    fn new() -> Self {
        let dir = tempfile::Builder::new()
            .prefix("h")
            .tempdir_in("/tmp")
            .unwrap();
        let socket = dir.path().join("s");
        let listener = UnixListener::bind(&socket).unwrap();

        Self {
            listener,
            socket,
            _dir: dir,
        }
    }
}

/// What the fake daemon writes on every connection.
#[cfg(test)]
#[cfg(unix)]
enum Reply {
    /// The tagged wire outcome placed inside one hook reply.
    Verdict(Value),
    /// A frame that is not JSON.
    Malformed,
    /// Holds the connection open past the hook budget without writing a byte.
    Silent,
    /// Closes the connection before writing a byte.
    Close,
}

/// Writes a hook reply, accepting a closed peer as normal: the child can
/// exit as soon as it has what it needs, so replying is expected to fail.
#[cfg(test)]
#[cfg(unix)]
fn write_hook_reply(stream: &mut UnixStream, bytes: &[u8]) {
    match stream.write_all(bytes) {
        Ok(()) => {}
        Err(error) if error.kind() == ErrorKind::BrokenPipe => {}
        Err(error) => panic!("hook reply failed: {error}"),
    }
}

/// Serves every connection until `stop` is set, returning the IDs it saw.
#[cfg(test)]
#[cfg(unix)]
fn serve(
    listener: UnixListener,
    reply: Reply,
) -> (JoinHandle<Vec<String>>, Arc<AtomicBool>) {
    let stop = Arc::new(AtomicBool::new(false));
    let worker_stop = Arc::clone(&stop);
    let deadline = Instant::now()
        .checked_add(LONG_WAIT)
        .unwrap_or_else(Instant::now);

    let worker = thread::spawn(move || {
        listener.set_nonblocking(true).unwrap();
        let mut ids = Vec::new();
        let mut silent = Vec::new();

        loop {
            let Some(mut stream) = accept_bounded(&listener, &worker_stop, deadline)
            else {
                // Parked streams stay open until the worker stops.
                drop(silent);

                return ids;
            };

            stream.set_read_timeout(Some(SHORT_WAIT)).unwrap();

            let request = {
                let mut line = Vec::new();
                let mut reader = BufReader::new(&mut stream);
                let read = reader.read_until(b'\n', &mut line).unwrap();

                assert!(read > 0, "fake daemon saw an empty request");

                serde_json::from_slice::<Value>(&line).unwrap()
            };

            assert_eq!(request["kind"], json!("hook"));
            assert_eq!(request["hook"], json!("eventBefore"));
            assert_eq!(request["call"]["name"], json!("p5-fixture"));

            let id = request["call"]["input"]["id"].as_str().unwrap().to_owned();
            ids.push(id);

            match &reply {
                Reply::Verdict(outcome) => {
                    let reply = json!({
                        "kind": "hook",
                        "id": request["id"],
                        "version": 1,
                        "outcome": outcome,
                    });
                    let mut frame = serde_json::to_vec(&reply).unwrap();
                    frame.push(b'\n');
                    write_hook_reply(&mut stream, &frame);
                }
                Reply::Malformed => {
                    write_hook_reply(&mut stream, b"not json\n");
                }
                Reply::Silent => {
                    silent.push(stream);
                }
                Reply::Close => {}
            }
        }
    });

    (worker, stop)
}

/// Accepts one client before `deadline`, or none once `stop` is set.
#[cfg(test)]
#[cfg(unix)]
fn accept_bounded(
    listener: &UnixListener,
    stop: &AtomicBool,
    deadline: Instant,
) -> Option<UnixStream> {
    loop {
        if stop.load(Ordering::SeqCst) {
            return None;
        }

        match listener.accept() {
            Ok((stream, _)) => return Some(stream),
            Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                assert!(Instant::now() < deadline, "fake daemon saw no connection");

                thread::sleep(Duration::from_millis(5));
            }
            Err(error) => panic!("fake daemon accept failed: {error}"),
        }
    }
}

/// Runs `follow` with one hook and no stdin input.
#[cfg(test)]
#[cfg(unix)]
fn follow_with_hook(dir: &Path, socket: &Path, max_polls: u32) -> ChildGuard {
    assert!(
        socket.exists(),
        "hook socket missing before child spawn: {socket:?}"
    );

    let child = Command::new(env!("CARGO_BIN_EXE_sourcefed-core"))
        .args(["follow", "--job", "fixture", "--every", "1"])
        .arg("--state-dir")
        .arg(dir)
        .args(["--max-polls", &max_polls.to_string()])
        .arg("--event-before-socket")
        .arg(socket)
        .args(["--event-before-plugin", "p5-fixture"])
        .env("HOME", socket.parent().unwrap())
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    let mut child = ChildGuard(child);

    drop(child.stdin());

    child
}

/// The position key `follow --job fixture` writes under.
#[cfg(test)]
#[cfg(unix)]
fn follow_key() -> PositionKey {
    PositionKey {
        monitor: MonitorId::new("fixture".into()).unwrap(),
        source: SourceName::new("timer".into()).unwrap(),
    }
}

/// Reports what may make the CLI reject `socket` as an untrusted path.
#[cfg(test)]
#[cfg(unix)]
fn trust_diag(socket: &Path) -> String {
    let describe = |path: &Path| {
        std::fs::symlink_metadata(path).ok().map(|meta| {
            format!(
                "uid {} mode {:o} is_socket {} is_dir {}",
                meta.uid(),
                meta.mode(),
                meta.file_type().is_socket(),
                meta.file_type().is_dir(),
            )
        })
    };

    let parent = socket.parent();

    format!(
        "HOME: {:?}; absolute: {}; parent {:?}: {:?}; socket {:?}: {:?}",
        std::env::var_os("HOME"),
        socket.is_absolute(),
        parent,
        parent.and_then(describe),
        socket,
        describe(socket),
    )
}

#[test]
fn an_acknowledged_event_is_never_printed_again_after_a_restart() {
    let dir = tempfile::tempdir().unwrap();
    let follow = |max_polls: u32| {
        Command::new(env!("CARGO_BIN_EXE_sourcefed-core"))
            .args(["follow", "--job", "deploy", "--every", "1"])
            .arg("--state-dir")
            .arg(dir.path())
            .args(["--max-polls", &max_polls.to_string()])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::inherit())
            .spawn()
            .unwrap()
    };

    // The first poll saves the next firing and each later one prints a
    // firing, so sixteen one-second polls keep the run going for about
    // fifteen seconds unless a stop ends it.
    let mut first = ChildGuard(follow(16));
    let stdout = BufReader::new(first.stdout().unwrap());
    let events = line_receiver(stdout);

    let line = recv_line(&events.rx, Instant::now() + LONG_WAIT, "the first event");
    let event: Value = serde_json::from_str(&line).unwrap();
    let id = event["id"].as_str().unwrap().to_owned();
    let at = event["at"].as_str().unwrap();

    assert_eq!(id, format!("timer:deploy:{at}"));
    assert_eq!(event["kind"], "timer.fired");
    assert_eq!(
        event["subject"],
        json!({ "source": "timer", "key": "deploy" })
    );
    assert_eq!(event["summary"], format!("timer deploy fired at {at}"));

    // The next firing is printed too, and is never acknowledged.
    let line =
        recv_line(&events.rx, Instant::now() + SHORT_WAIT, "the second event");
    let later: Value = serde_json::from_str(&line).unwrap();
    let later = later["id"].as_str().unwrap().to_owned();

    let mut stdin = first.stdin().unwrap();
    writeln!(stdin, "ack {id}").unwrap();
    writeln!(stdin, "stop").unwrap();
    drop(stdin);
    let stopping = Instant::now();

    let rest = remaining_ids(&events.rx, Instant::now() + SHORT_WAIT);

    assert!(first.wait_bounded(Instant::now() + LONG_WAIT).success());
    events.join_bounded(Instant::now() + SHORT_WAIT);
    // The polls left after the second event would take about thirteen
    // seconds. A stop ends the run within one poll, with room for a slow
    // machine.
    assert!(stopping.elapsed() < Duration::from_secs(3));
    assert!(!rest.contains(&id));

    // What the first run printed and never acknowledged, oldest first.
    let unacknowledged: Vec<String> = iter::once(later).chain(rest).collect();
    let seen: HashSet<&String> = unacknowledged.iter().chain([&id]).collect();

    // The saved position resumes the timer, so the second run prints firings
    // the first never saw, and never the one it acknowledged. The pending
    // events are saved too, so it prints each unacknowledged one again, once
    // and in the same order.
    let mut second = ChildGuard(follow(3));
    drop(second.stdin());
    let stdout = BufReader::new(second.stdout().unwrap());
    let events = line_receiver(stdout);
    let printed = remaining_ids(&events.rx, Instant::now() + LONG_WAIT);
    let fresh = printed.iter().filter(|printed| !seen.contains(*printed));
    let again: Vec<&String> = printed
        .iter()
        .filter(|printed| unacknowledged.contains(*printed))
        .collect();

    assert!(second.wait_bounded(Instant::now() + LONG_WAIT).success());
    events.join_bounded(Instant::now() + LONG_WAIT);
    assert!(!printed.contains(&id));
    assert_eq!(again, unacknowledged.iter().collect::<Vec<_>>());
    assert_ne!(fresh.count(), 0);
}

#[cfg(unix)]
#[test]
fn a_kept_event_is_printed_with_its_annotations() {
    let dir = tempfile::tempdir().unwrap();
    let daemon = FakeDaemon::new();
    let socket = daemon.socket.clone();
    let (worker, stop) = serve(
        daemon.listener,
        Reply::Verdict(json!({
            "kind": "annotate",
            "fields": { "fixture": "keep" },
        })),
    );

    let mut child = follow_with_hook(dir.path(), &socket, 2);
    let stdout = BufReader::new(child.stdout().unwrap());
    let events = line_receiver(stdout);
    let line = recv_line(&events.rx, Instant::now() + LONG_WAIT, "the kept event");

    let event: Value = serde_json::from_str(&line).unwrap();
    let id = event["id"].as_str().unwrap().to_owned();

    assert_eq!(event["annotations"], json!({ "fixture": "keep" }));
    assert_eq!(
        id,
        format!("timer:fixture:{}", event["at"].as_str().unwrap())
    );

    let status = child.wait_bounded(Instant::now() + LONG_WAIT);
    let stderr = child.stderr_text();
    events.join_bounded(Instant::now() + SHORT_WAIT);
    stop.store(true, Ordering::SeqCst);

    let ids = join_bounded(worker, Instant::now() + SHORT_WAIT);

    assert!(status.success(), "stderr: {stderr}");
    assert_eq!(ids, [id.as_str()], "stderr: {stderr}");

    let store = Store::open(dir.path()).unwrap();
    let pending = store.pending(&follow_key()).unwrap();

    assert_eq!(pending.len(), 1);
    assert_eq!(pending.front().unwrap().id().as_str(), id);
}

#[test]
#[cfg(unix)]
fn a_dropped_event_is_seen_but_not_pending() {
    let dir = tempfile::tempdir().unwrap();
    let daemon = FakeDaemon::new();
    let socket = daemon.socket.clone();
    let (worker, stop) =
        serve(daemon.listener, Reply::Verdict(json!({ "kind": "drop" })));

    let mut child = follow_with_hook(dir.path(), &socket, 2);
    let stdout = BufReader::new(child.stdout().unwrap());
    let events = line_receiver(stdout);

    let printed = remaining_ids(&events.rx, Instant::now() + LONG_WAIT);

    let status = child.wait_bounded(Instant::now() + LONG_WAIT);
    let stderr = child.stderr_text();

    events.join_bounded(Instant::now() + SHORT_WAIT);
    stop.store(true, Ordering::SeqCst);

    let ids = join_bounded(worker, Instant::now() + SHORT_WAIT);

    assert!(status.success(), "stderr: {stderr}");
    assert!(
        stderr
            .lines()
            .any(|line| line == "sourcefed-core: plugin-drop:p5-fixture"),
        "stderr: {stderr}; {}",
        trust_diag(&socket)
    );

    let store = Store::open(dir.path()).unwrap();
    let key = follow_key();
    let pending_ids: Vec<String> = store
        .pending(&key)
        .into_iter()
        .flatten()
        .map(|event| event.id().as_str().to_owned())
        .collect();

    assert!(
        printed.is_empty(),
        "stderr: {stderr}; daemon saw {ids:?}; pending {pending_ids:?}; printed {printed:?}; HOME: {:?}, socket: {:?}",
        std::env::var_os("HOME"),
        socket
    );
    assert_eq!(ids.len(), 1, "stderr: {stderr}");
    let id = EventId::new(ids.into_iter().next().unwrap()).unwrap();

    assert!(store.is_seen(&key, &id));
    assert_eq!(store.pending(&key).map_or(0, VecDeque::len), 0);
}

#[cfg(unix)]
#[test]
fn a_failed_hook_keeps_the_event() {
    for (kind, reply, reason, expect_request) in [
        (
            "timeout",
            Reply::Silent,
            "sourcefed-core: event-before-timeout",
            true,
        ),
        (
            "decode",
            Reply::Malformed,
            "sourcefed-core: event-before-decode",
            true,
        ),
        (
            "peer close",
            Reply::Close,
            "sourcefed-core: event-before-peer-closed",
            true,
        ),
    ] {
        let dir = tempfile::tempdir().unwrap();
        let daemon = FakeDaemon::new();
        let socket = daemon.socket.clone();
        let (worker, stop) = serve(daemon.listener, reply);

        let mut child = follow_with_hook(dir.path(), &socket, 2);
        let stdout = BufReader::new(child.stdout().unwrap());
        let events = line_receiver(stdout);
        let description = format!("the event kept after a {kind}");
        let line = recv_line(&events.rx, Instant::now() + SHORT_WAIT, &description);
        let event: Value = serde_json::from_str(&line).unwrap();
        let at = event["at"].as_str().unwrap();

        assert_eq!(event["id"], format!("timer:fixture:{at}"));
        assert_eq!(event["kind"], "timer.fired");
        assert_eq!(
            event["subject"],
            json!({ "source": "timer", "key": "fixture" })
        );
        assert_eq!(event["summary"], format!("timer fixture fired at {at}"));
        assert!(at.contains('T') && at.ends_with('Z'), "at is {at:?}");

        let status = child.wait_bounded(Instant::now() + SHORT_WAIT);
        let stderr = child.stderr_text();
        events.join_bounded(Instant::now() + SHORT_WAIT);
        stop.store(true, Ordering::SeqCst);
        let ids = join_bounded(worker, Instant::now() + SHORT_WAIT);

        assert!(status.success(), "stderr: {stderr}");

        if expect_request {
            let empty_ids: [String; 0] = [];
            assert_ne!(ids, empty_ids, "stderr: {stderr}; {description}");
        }

        assert!(
            stderr.lines().any(|line| line == reason),
            "stderr: {stderr}; {}",
            trust_diag(&socket)
        );
    }
}

#[cfg(unix)]
#[test]
fn the_plugin_name_and_socket_are_required_together() {
    let dir = tempfile::tempdir().unwrap();
    let daemon = FakeDaemon::new();
    let socket = daemon.socket.to_str().unwrap();

    for (given, missing) in [
        (
            vec!["--event-before-socket", socket],
            "--event-before-plugin <EVENT_BEFORE_PLUGIN>",
        ),
        (
            vec!["--event-before-plugin", "p5-fixture"],
            "--event-before-socket <EVENT_BEFORE_SOCKET>",
        ),
    ] {
        let output = Command::new(env!("CARGO_BIN_EXE_sourcefed-core"))
            .args(["follow", "--job", "fixture", "--every", "1"])
            .arg("--state-dir")
            .arg(dir.path())
            .args(["--max-polls", "1"])
            .args(given)
            .output()
            .unwrap();
        let stderr = String::from_utf8_lossy(&output.stderr);

        assert_eq!(output.status.code(), Some(2), "stderr: {stderr}");
        assert!(
            stderr.lines().any(|line| {
                line == "error: the following required arguments were not provided:"
            }),
            "stderr: {stderr}"
        );
        assert!(
            stderr.lines().any(|line| line == format!("  {missing}")),
            "stderr: {stderr}"
        );
    }
}

#[test]
fn a_job_over_the_cap_is_rejected() {
    let dir = tempfile::tempdir().unwrap();
    let long = "x".repeat(MAX_JOB_LEN + 1);
    let output = Command::new(env!("CARGO_BIN_EXE_sourcefed-core"))
        .args(["follow", "--job", &long, "--every", "1"])
        .arg("--state-dir")
        .arg(dir.path())
        .args(["--max-polls", "1"])
        .output()
        .unwrap();
    let stderr = String::from_utf8_lossy(&output.stderr);

    assert_eq!(output.status.code(), Some(2), "stderr: {stderr}");
    let expected = format!(
        "error: invalid value '{long}' for '--job <JOB>': job exceeds 128 bytes"
    );
    assert!(
        stderr.lines().any(|line| line == expected),
        "stderr: {stderr}"
    );

    let job = "x".repeat(MAX_JOB_LEN);
    let fresh_dir = tempfile::tempdir().unwrap();
    let child = Command::new(env!("CARGO_BIN_EXE_sourcefed-core"))
        .args(["follow", "--job", &job, "--every", "1"])
        .arg("--state-dir")
        .arg(fresh_dir.path())
        .args(["--max-polls", "2"])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    let mut child = ChildGuard(child);

    drop(child.stdin());

    let stdout = BufReader::new(child.stdout().unwrap());
    let events = line_receiver(stdout);

    let status = child.wait_bounded(Instant::now() + LONG_WAIT);
    let stderr = child.stderr_text();

    assert!(status.success(), "stderr: {stderr}");

    let line = recv_line(
        &events.rx,
        Instant::now() + LONG_WAIT,
        "the capped job event",
    );
    let event: Value = serde_json::from_str(&line).unwrap();
    let id = event["id"].as_str().unwrap();

    assert_eq!(
        id,
        format!("timer:{job}:{}", event["at"].as_str().unwrap()),
        "stderr: {stderr}"
    );
    assert!(
        id.len() <= 165,
        "id is {} bytes; stderr: {stderr}",
        id.len()
    );

    events.join_bounded(Instant::now() + SHORT_WAIT);
}

#[test]
#[cfg(unix)]
fn a_dropped_id_is_not_re_emitted_after_a_restart() {
    let dir = tempfile::tempdir().unwrap();
    let daemon = FakeDaemon::new();
    let socket = daemon.socket.clone();
    let (worker, stop) =
        serve(daemon.listener, Reply::Verdict(json!({ "kind": "drop" })));

    let mut first = follow_with_hook(dir.path(), &socket, 2);
    let stdout = BufReader::new(first.stdout().unwrap());
    let events = line_receiver(stdout);
    let printed = remaining_ids(&events.rx, Instant::now() + LONG_WAIT);

    let status = first.wait_bounded(Instant::now() + LONG_WAIT);
    let stderr = first.stderr_text();

    events.join_bounded(Instant::now() + SHORT_WAIT);
    stop.store(true, Ordering::SeqCst);

    let ids = join_bounded(worker, Instant::now() + SHORT_WAIT);

    assert!(status.success(), "stderr: {stderr}");
    assert!(
        stderr
            .lines()
            .any(|line| line == "sourcefed-core: plugin-drop:p5-fixture"),
        "stderr: {stderr}; {}",
        trust_diag(&socket)
    );

    let store = Store::open(dir.path()).unwrap();
    let key = follow_key();
    let pending_ids: Vec<String> = store
        .pending(&key)
        .into_iter()
        .flatten()
        .map(|event| event.id().as_str().to_owned())
        .collect();

    drop(store);

    assert!(
        printed.is_empty(),
        "stderr: {stderr}; daemon saw {ids:?}; pending {pending_ids:?}; printed {printed:?}; HOME: {:?}, socket: {:?}",
        std::env::var_os("HOME"),
        socket
    );
    let empty_ids: [String; 0] = [];

    assert_ne!(ids, empty_ids, "stderr: {stderr}");
    let dropped = ids.into_iter().next().unwrap();

    let daemon = FakeDaemon::new();
    let socket = daemon.socket.clone();
    let (worker, stop) =
        serve(daemon.listener, Reply::Verdict(json!({ "kind": "allow" })));

    let mut second = follow_with_hook(dir.path(), &socket, 2);
    let stdout = BufReader::new(second.stdout().unwrap());
    let events = line_receiver(stdout);
    let printed = remaining_ids(&events.rx, Instant::now() + LONG_WAIT);

    let status = second.wait_bounded(Instant::now() + LONG_WAIT);
    let stderr = second.stderr_text();
    events.join_bounded(Instant::now() + LONG_WAIT);
    stop.store(true, Ordering::SeqCst);
    join_bounded(worker, Instant::now() + SHORT_WAIT);

    assert!(status.success(), "stderr: {stderr}");
    let empty_printed: [String; 0] = [];

    assert_ne!(printed, empty_printed, "stderr: {stderr}");
    assert!(
        !printed.contains(&dropped),
        "stderr: {stderr}; the dropped id {dropped} was printed again"
    );
}

#[test]
fn an_empty_job_is_rejected() {
    let dir = tempfile::tempdir().unwrap();
    let output = Command::new(env!("CARGO_BIN_EXE_sourcefed-core"))
        .args(["follow", "--job", "", "--every", "1"])
        .arg("--state-dir")
        .arg(dir.path())
        .args(["--max-polls", "1"])
        .output()
        .unwrap();
    let stderr = String::from_utf8_lossy(&output.stderr);

    assert_eq!(output.status.code(), Some(2), "stderr: {stderr}");
    assert!(
        stderr.lines().any(|line| {
            line == "error: invalid value '' for '--job <JOB>': job is empty"
        }),
        "stderr: {stderr}"
    );
}

#[test]
fn a_max_polls_exit_prints_the_completion_marker() {
    let dir = tempfile::tempdir().unwrap();
    let mut child = ChildGuard(
        Command::new(env!("CARGO_BIN_EXE_sourcefed-core"))
            .args(["follow", "--job", "fixture", "--every", "1"])
            .arg("--state-dir")
            .arg(dir.path())
            .args(["--max-polls", "2"])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .unwrap(),
    );

    drop(child.stdin());

    assert!(child.wait_bounded(Instant::now() + LONG_WAIT).success());

    let mut stderr = String::new();

    child
        .0
        .stderr
        .take()
        .unwrap()
        .read_to_string(&mut stderr)
        .unwrap();

    assert_eq!(stderr.trim(), "sourcefed-core: follow-complete");
}

#[test]
fn a_zero_poll_run_prints_no_completion_marker() {
    let dir = tempfile::tempdir().unwrap();
    let mut child = ChildGuard(
        Command::new(env!("CARGO_BIN_EXE_sourcefed-core"))
            .args(["follow", "--job", "fixture", "--every", "1"])
            .arg("--state-dir")
            .arg(dir.path())
            .args(["--max-polls", "0"])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .unwrap(),
    );

    drop(child.stdin());

    assert!(child.wait_bounded(Instant::now() + LONG_WAIT).success());

    let mut stderr = String::new();

    child
        .0
        .stderr
        .take()
        .unwrap()
        .read_to_string(&mut stderr)
        .unwrap();

    assert_eq!(stderr.trim(), "", "stderr: {stderr}");
}
