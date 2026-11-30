#!/usr/bin/env ruby
# Structural verifier for the gate-structure check.
# Stdlib only: reads the env-named workflows and guard scripts, prints PASS/FAIL
# lines, and exits non-zero when any FAIL line was printed.
require 'yaml'
require 'digest'

REQUIRED = %w[check pi-integration timer-integration format review review-fixtures-macos].freeze
GUARD_MESSAGE = 'review blocked: pull request from a fork; no secrets for the reviewer'
CANONICAL = 'c066073e16a420c0bc171dc1926a6f210e616482'
ALLOWLIST = %w[
  .github/scripts/guard-review-inputs.sh
  .github/scripts/carry-forward.sh
  .github/scripts/pr-body-hash.sh
  .github/scripts/review-prompt.txt
  .github/scripts/enforce-review-verdict.sh
  .github/scripts/test-carry-forward.sh
  .github/scripts/check-review-output.sh
].freeze

CONFIG = %w[
  HEAD_WORKFLOW
  BASE_WORKFLOW
  HEAD_GUARD
  BASE_GUARD
  HEAD_SHA
  BASE_SHA
  HEAD_REPO
  BASE_REPO
].freeze

HEAD_REPO_EXPR = '${{ github.event.pull_request.head.repo.full_name }}'
PIN_RUN = 'git checkout "$BASE_SHA" -- .github/scripts'

$failed = false

def pass(name)
  puts "PASS #{name}"
end

def fail_line(reason, detail = nil)
  $failed = true
  if detail.nil?
    puts "FAIL #{reason}"
  else
    puts "FAIL #{reason}: #{detail.to_s.gsub(/[\r\n]+/, ' ')}"
  end
end

# Run one check; print its PASS line only when it printed no FAIL line.
def check(name)
  before = $failed
  yield
  pass(name) if $failed == before
end

def require_config!
  CONFIG.each do |name|
    value = ENV[name]
    if value.nil? || value.empty?
      fail_line('config-missing', name)
      exit 1
    end
  end
end

def load_workflow(name, label)
  YAML.safe_load(File.read(ENV.fetch(name)))
rescue StandardError
  fail_line('workflow-unparseable', label)
  exit 1
end

def jobs_of(parsed)
  parsed.is_a?(Hash) && parsed['jobs'].is_a?(Hash) ? parsed['jobs'] : {}
end

def review_hash(jobs)
  jobs['review'].is_a?(Hash) ? jobs['review'] : {}
end

def steps_of(job)
  job['steps'].is_a?(Array) ? job['steps'] : []
end

def guard_step(jobs)
  steps_of(review_hash(jobs)).find { |step| step.is_a?(Hash) && step['id'] == 'guard' }
end

def step_label(step, index)
  name = step['name'].to_s
  return name unless name.empty?

  id = step['id'].to_s
  return id unless id.empty?

  "step #{index + 1}"
end

def guard_text(name)
  File.read(ENV.fetch(name))
rescue StandardError
  ''
end

def blob_hash(name)
  data = File.binread(ENV.fetch(name))
  Digest::SHA1.hexdigest("blob #{data.bytesize}\0".b + data)
rescue StandardError
  nil
end

# 1. The guard step must run before any step that reads a secret.
def secret_text?(text)
  ['secrets.', 'secrets[', 'github.token'].any? { |marker| text.to_s.include?(marker) }
end

def referenced_secret_env?(text, names)
  names.any? do |name|
    text.include?("env.#{name}") || text.include?("$#{name}") || text.include?("${{ env.#{name} }}")
  end
end

def check_guard_before_secrets(jobs)
  review = jobs['review']
  unless review.is_a?(Hash) && review['steps'].is_a?(Array)
    fail_line('review-job-missing')
    return
  end

  steps = review['steps']
  guard_index = steps.index { |step| step.is_a?(Hash) && step['id'] == 'guard' }
  if guard_index.nil?
    fail_line('guard-step-missing')
    return
  end

  secret_envs = []
  job_env = review['env']
  if job_env.is_a?(Hash)
    secret_envs.concat(job_env.select { |_key, value| secret_text?(value) }.keys)
    fail_line('guard-step-after-secrets', 'job env') if job_env.values.any? { |value| secret_text?(value) }
  end

  steps.each_with_index do |step, index|
    next if index >= guard_index || !step.is_a?(Hash)

    text = [step['env'], step['with'], step['run']].map(&:to_s).join("\n")
    if step['env'].is_a?(Hash)
      secret_envs.concat(step['env'].select { |_key, value| secret_text?(value) }.keys)
    end
    unsafe = secret_text?(text) || referenced_secret_env?(text, secret_envs)
    fail_line('guard-step-after-secrets', step_label(step, index)) if unsafe
  end
end

# 2. The base guard must fail a fork PR by name before the review reads secrets.
def check_fork_fails_closed(jobs)
  unless guard_text('BASE_GUARD').include?(GUARD_MESSAGE)
    fail_line('fork-not-fail-closed-by-name', 'base guard lacks the named fork message')
  end

  guard = guard_step(jobs)
  env = guard.is_a?(Hash) ? guard['env'] : nil
  unless env.is_a?(Hash) && env['HEAD_REPO'] == HEAD_REPO_EXPR
    fail_line('fork-not-fail-closed-by-name', 'guard step does not receive HEAD_REPO')
  end

  unless guard.is_a?(Hash) && guard['run'].to_s.include?('bash .github/scripts/guard-review-inputs.sh')
    fail_line('fork-not-fail-closed-by-name', 'guard step does not invoke guard-review-inputs.sh')
  end
end

# 3. Both repositories must be known to judge fork ambiguity.
def check_fork_ambiguity
  if ENV.fetch('HEAD_REPO', '').empty? || ENV.fetch('BASE_REPO', '').empty?
    fail_line('fork-ambiguity', 'head or base repository is unknown')
  end
end

# 4. The review job must exist on every PR event, including failed dependencies.
def check_review_always(jobs)
  condition = review_hash(jobs)['if'].to_s.strip
  condition = condition.sub(/\A\$\{\{/, '').sub(/\}\}\z/, '').strip
  unless condition.start_with?('always()') && !condition.match?(/\bfalse\b/)
    fail_line('review-not-always')
  end
end

# 5. Every required context must exist and must never be optional.
def check_continue_on_error(jobs)
  REQUIRED.each do |name|
    job = jobs[name]
    unless job.is_a?(Hash)
      fail_line('required-job-missing', name)
      next
    end

    value = job['continue-on-error']
    truthy = value == true || (value.is_a?(String) && !value.strip.empty? && value.strip.downcase != 'false')
    fail_line('continue-on-error-on-required-job', name) if truthy
  end
end

# 6. The review job must pin its scripts to the base SHA, with an explicit allowlist.
def check_pin_base_scripts(jobs)
  steps = steps_of(review_hash(jobs))
  index = steps.index do |candidate|
    candidate.is_a?(Hash) && candidate['run'].to_s.include?(PIN_RUN)
  end
  if index.nil?
    fail_line('proof-step-missing', 'pin review scripts to base')
    return
  end

  step = steps[index]
  run = step['run'].to_s
  fail_line('proof-step-conditional', 'pin review scripts') if step.key?('if')
  missing = ALLOWLIST.reject { |file| run.include?(file) }
  unless missing.empty?
    fail_line('proof-step-run-target-not-allowlisted', "pin review scripts: missing #{missing.join(', ')}")
  end

  later = steps.drop(index + 1)
  unsafe = later.select do |candidate|
    next false unless candidate.is_a?(Hash)

    uses = candidate['uses'].to_s
    body = candidate['run'].to_s
    uses.start_with?('actions/checkout@') ||
      body.include?('git checkout HEAD -- .github/scripts') ||
      body.include?('git checkout "$HEAD_SHA" -- .github/scripts')
  end
  unless unsafe.empty?
    names = unsafe.map { |candidate| candidate['name'] || 'step' }
    fail_line('proof-step-run-target-not-allowlisted', "pin review scripts: later checkout #{names.join(', ')}")
  end
end

# 7. The macOS fixture leg must be unconditional and use pinned base scripts.
def check_macos_fixtures(jobs)
  job = jobs['review-fixtures-macos']
  unless job.is_a?(Hash)
    fail_line('proof-step-missing', 'review-fixtures-macos')
    return
  end

  fail_line('proof-step-run-target-not-allowlisted', 'review-fixtures-macos') unless job['runs-on'] == 'macos-latest'
  fail_line('proof-step-conditional', 'review-fixtures-macos') if job.key?('if')

  steps = steps_of(job)
  steps.each do |step|
    next unless step.is_a?(Hash)

    fail_line('proof-step-conditional', "review-fixtures-macos #{step['name']}") if step.key?('if')

    uses = step['uses'].to_s.strip
    unless uses.empty? || uses.match?(/@[0-9a-f]{40}\z/)
      fail_line('proof-step-scripts-not-base-pinned', "review-fixtures-macos #{step['name']} not pinned")
    end
  end

  unless steps.any? { |step| step.is_a?(Hash) && step['run'].to_s.include?('.github/scripts/') }
    fail_line('proof-step-scripts-not-base-pinned', 'review-fixtures-macos')
  end
end

# 8. A fresh posted review must be required at the reviewed head.
def check_fresh_review(jobs)
  fresh = steps_of(review_hash(jobs)).find do |step|
    step.is_a?(Hash) && step['name'] == 'Require a fresh posted review'
  end
  if fresh.nil?
    fail_line('proof-step-missing', 'require a fresh posted review')
    return
  end

  condition = fresh['if'].to_s
  run = fresh['run'].to_s
  enforced = condition.include?("steps.post_review.outcome != 'success'") &&
             run.include?('::error::') && run.include?('exit 1')
  fail_line('proof-step-missing', 'fresh review enforcement absent') unless enforced
end

# 9. The guard script must be byte-identical at base and head to the canonical blob.
def check_guard_blob
  base_hash = blob_hash('BASE_GUARD')
  fail_line('guard-script-base-blob-mismatch', base_hash || 'unreadable') unless base_hash == CANONICAL

  head_hash = blob_hash('HEAD_GUARD')
  if head_hash.nil?
    fail_line('guard-script-blob-mismatch', 'head guard script unreadable')
  elsif head_hash != CANONICAL
    fail_line('guard-script-blob-mismatch', head_hash)
  end
end

def main
  require_config!

  head_workflow = load_workflow('HEAD_WORKFLOW', 'head')
  load_workflow('BASE_WORKFLOW', 'base')
  jobs = jobs_of(head_workflow)

  check('guard-before-secrets') { check_guard_before_secrets(jobs) }
  check('fork-fails-closed-by-name') { check_fork_fails_closed(jobs) }
  check('fork-ambiguity') { check_fork_ambiguity }
  check('review-always') { check_review_always(jobs) }
  check('no-continue-on-error-required') { check_continue_on_error(jobs) }
  check('proof-pin-base-scripts') { check_pin_base_scripts(jobs) }
  check('proof-macos-fixtures') { check_macos_fixtures(jobs) }
  check('proof-fresh-review') { check_fresh_review(jobs) }
  check('guard-script-blob') { check_guard_blob }

  exit($failed ? 1 : 0)
end

main
