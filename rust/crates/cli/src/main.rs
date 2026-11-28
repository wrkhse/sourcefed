//! `sourcefed-core` follows a timer and prints its events as JSON lines.

use std::collections::HashSet;
use std::error::Error;
use std::io::{self, Write};
#[cfg(unix)]
use std::os::unix::fs::{FileTypeExt, MetadataExt};
use std::path::PathBuf;
use std::process::ExitCode;
use std::sync::Arc;
use std::thread;
#[cfg(unix)]
use std::time::Duration;

use clap::{Args, Parser, Subcommand};
use sourcefed_cli::{Inputs, ReaderState, input_channel, parse_job, read_input};
#[cfg(unix)]
use sourcefed_core::{BeforeVerdict, Event, FramedEventBefore};
use sourcefed_core::{EngineState, EventBefore, EventId, PollEngine};

#[derive(Parser)]
#[command(name = "sourcefed-core", version)]
struct Cli {
    #[command(subcommand)]
    command: Command,
}

#[derive(Subcommand)]
enum Command {
    /// Follows a timer and prints each event as one JSON line. Each poll
    /// reads a bounded number of ack and stop lines from stdin; a line over
    /// 512 bytes is discarded with a diagnostic. If it runs another 65536
    /// bytes without a newline, the reader logs discard-bound-exceeded and
    /// discards the remainder in bounded chunks. A newline within the
    /// remainder discard's first mebibyte lets later ack and stop lines
    /// reach the reader unless the discarded-line budget is exhausted. The
    /// byte cap ends stdin reading with discard-total-cap-reached. The
    /// reader also logs discard-line-budget-exhausted and stops after
    /// discarding 64 over-long lines without sending an input. A successful
    /// input send resets the count; an invalid input does not.
    /// An ack sent while sourcefed-core is stopping may be ignored; its event
    /// is delivered again on the next run.
    Follow(Follow),
}

#[derive(Args)]
struct Follow {
    /// The job the timer fires.
    #[arg(long, value_parser = parse_job)]
    job: String,
    /// Seconds between firings, from 1 to 3600.
    #[arg(long)]
    every: u64,
    /// The directory that keeps the position and pending events.
    #[arg(long)]
    state_dir: PathBuf,
    /// The most polls this run makes before it exits.
    #[arg(long)]
    max_polls: u32,
    /// The tack daemon socket used for pre-commit verdicts.
    #[arg(long, requires = "event_before_plugin")]
    event_before_socket: Option<PathBuf>,
    /// The tack plugin that decides each event's fate.
    #[arg(long, requires = "event_before_socket")]
    event_before_plugin: Option<String>,
}

#[cfg(unix)]
struct ReportingHook {
    inner: FramedEventBefore,
    socket: PathBuf,
}

#[cfg(unix)]
impl EventBefore for ReportingHook {
    fn verdict(
        &self,
        event: &Event,
        budget: Duration,
    ) -> Result<BeforeVerdict, String> {
        let home = std::env::var_os("HOME");
        let describe = |path: &std::path::Path| {
            std::fs::symlink_metadata(path)
                .map(|meta| {
                    (
                        meta.uid(),
                        meta.mode(),
                        meta.file_type().is_socket(),
                        meta.file_type().is_dir(),
                    )
                })
                .ok()
        };
        let parent = self.socket.parent();
        eprintln!(
            "sourcefed-core: event-before-diag home={home:?} \
             socket={} meta={:?} parent={:?} parent_meta={:?}",
            self.socket.display(),
            describe(self.socket.as_path()),
            parent,
            parent.map(describe),
        );

        match self.inner.verdict(event, budget) {
            Ok(BeforeVerdict::Drop { reason }) => {
                eprintln!("sourcefed-core: {reason}");

                Ok(BeforeVerdict::Drop { reason })
            }
            Ok(verdict) => Ok(verdict),
            Err(reason) => {
                eprintln!("sourcefed-core: {reason}");

                Err(reason)
            }
        }
    }
}

fn main() -> ExitCode {
    let Command::Follow(args) = Cli::parse().command;

    match follow(args) {
        Ok(()) => ExitCode::SUCCESS,
        Err(error) => {
            eprintln!("sourcefed-core: {error}");

            ExitCode::FAILURE
        }
    }
}

fn follow(args: Follow) -> Result<(), Box<dyn Error>> {
    #[cfg(unix)]
    let hook: Option<Arc<dyn EventBefore>> = match (
        args.event_before_socket,
        args.event_before_plugin,
    ) {
        (Some(socket), Some(plugin)) => {
            let hook_socket = socket.clone();

            Some(Arc::new(ReportingHook {
                inner: FramedEventBefore::new(socket, plugin),
                socket: hook_socket,
            }))
        }
        (None, None) => None,
        _ => {
            return Err(
                    "--event-before-socket and --event-before-plugin must be used together"
                        .into(),
                );
        }
    };

    #[cfg(not(unix))]
    let hook: Option<Arc<dyn EventBefore>> = {
        if args.event_before_socket.is_some() || args.event_before_plugin.is_some() {
            return Err("eventBefore hooks need a Unix socket".into());
        }

        None
    };

    let mut engine = sourcefed_cli::engine_with_hook(
        args.job,
        args.every,
        &args.state_dir,
        hook,
    )?;
    let (sender, receiver) = input_channel();
    let stop = engine.handle();
    let reader = Arc::new(ReaderState::default());
    let state = Arc::clone(&reader);

    thread::spawn(move || {
        read_input(io::stdin().lock(), &stop, &state, &sender);
    });

    let mut inputs = Inputs::new(receiver, reader);
    let mut printed = HashSet::new();
    let mut completed = args.max_polls > 0;

    for _ in 0..args.max_polls {
        inputs.apply(&mut engine)?;
        let state = engine.run(1)?;
        print_new(&engine, &mut printed)?;

        if state != EngineState::Running {
            completed = false;

            break;
        }
    }

    inputs.finish(&mut engine)?;

    if completed {
        eprintln!("sourcefed-core: follow-complete");
    }

    Ok(())
}

fn print_new(
    engine: &PollEngine,
    printed: &mut HashSet<EventId>,
) -> Result<(), Box<dyn Error>> {
    let Some(pending) = engine.pending() else {
        return Ok(());
    };

    let mut out = io::stdout().lock();

    for event in &pending {
        if printed.insert(event.id().clone()) {
            writeln!(out, "{}", serde_json::to_string(event)?)?;
        }
    }

    out.flush()?;
    // Acknowledged IDs never return, so only pending ones need remembering.
    printed.retain(|id| pending.iter().any(|event| event.id() == id));

    Ok(())
}
