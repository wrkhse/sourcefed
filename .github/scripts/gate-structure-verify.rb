#!/usr/bin/env ruby
# Blob-manifest verifier for gate-structure. No YAML parsing and no PR code executed.
require 'digest'
require 'json'
require 'open3'

def need(name)
  value = ENV[name]
  if value.nil? || value.empty?
    puts "FAIL config-missing: #{name}"
    exit 1
  end
  value
end

%w[REPO BASE_SHA HEAD_SHA].each { |name| need(name) }

def fetch_file(repo, ref, path)
  stdout, _stderr, status = Open3.capture3(
    'gh', 'api', '-H', 'Accept: application/vnd.github.raw+json',
    "repos/#{repo}/contents/#{path}?ref=#{ref}"
  )
  status.success? && !stdout.empty? ? stdout.b : nil
rescue StandardError
  nil
end

def blob_sha(data)
  Digest::SHA1.hexdigest("blob #{data.bytesize}\0".b + data)
end

manifest_path = '.github/gate-manifest.json'
manifest = fetch_file(ENV.fetch('REPO'), ENV.fetch('BASE_SHA'), manifest_path)
if manifest.nil?
  puts "FAIL gate-file-missing: #{manifest_path}"
  exit 1
end

begin
  entries = JSON.parse(manifest).fetch('files')
rescue StandardError
  puts "FAIL manifest-unparseable: #{manifest_path}"
  exit 1
end

failed = false
entries.each do |entry|
  path = entry.fetch('path').to_s
  expected = entry.fetch('sha').to_s
  data = fetch_file(ENV.fetch('REPO'), ENV.fetch('HEAD_SHA'), path)
  if data.nil?
    puts "FAIL gate-file-missing: #{path}"
    failed = true
    next
  end
  actual = blob_sha(data)
  if actual == expected
    puts "PASS #{path}"
  else
    puts "FAIL gate-file-mismatch: #{path} #{actual}"
    failed = true
  end
end

exit(failed ? 1 : 0)
