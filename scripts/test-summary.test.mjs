import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, test } from "node:test"
import { fileURLToPath } from "node:url"
import { decodeXmlEntities, parseJUnitResults, summarize } from "./test-summary.mjs"

const scriptPath = fileURLToPath(new URL("./test-summary.mjs", import.meta.url))

// Mirrors Node's JUnit reporter: leaf <testcase> elements carry the file
// attribute, suites nest, and suite tests= attributes (3 + 2 + 1 = 6 here)
// do not equal the leaf testcase total (4).
const passingXml = `<?xml version="1.0" encoding="utf-8"?>
<testsuites>
	<testsuite name="alpha" time="0.010000" disabled="0" errors="0" tests="3" failures="0" skipped="0" timestamp="2026-12-05T00:00:00.000Z" hostname="runner">
		<testsuite name="alpha inner" time="0.005000" disabled="0" errors="0" tests="2" failures="0" skipped="0" timestamp="2026-12-05T00:00:00.000Z" hostname="runner">
			<testcase name="deep one" time="0.001000" classname="alpha inner" file="/repo/alpha.test.ts"/>
			<testcase name="deep two" time="0.001000" classname="alpha inner" file="/repo/alpha.test.ts"/>
		</testsuite>
		<testcase name="alpha top" time="0.002000" classname="alpha" file="/repo/alpha.test.ts"/>
	</testsuite>
	<testsuite name="beta" time="0.003000" disabled="0" errors="0" tests="1" failures="0" skipped="0" timestamp="2026-12-05T00:00:00.000Z" hostname="runner">
		<testcase name="beta one" time="0.001000" classname="beta" file="/repo/beta.test.ts"/>
	</testsuite>
	<!-- tests 4 -->
	<!-- suites 3 -->
	<!-- pass 4 -->
	<!-- fail 0 -->
	<!-- cancelled 0 -->
	<!-- skipped 0 -->
	<!-- todo 0 -->
	<!-- duration_ms 20.000000 -->
</testsuites>
`

const failingXml = `<?xml version="1.0" encoding="utf-8"?>
<testsuites>
	<testsuite name="gamma" time="0.010000" disabled="0" errors="0" tests="2" failures="1" skipped="0" timestamp="2026-12-05T00:00:00.000Z" hostname="runner">
		<testcase name="passes" time="0.001000" classname="gamma" file="/repo/gamma.test.ts"/>
		<testcase name="rejects > &lt;bad&gt; &amp; &quot;input&quot;" time="0.002000" classname="gamma" file="/repo/gamma.test.ts" failure="Expected values to be strictly equal:&#10;&#10;1 !== 2&#10;">
			<failure type="testCodeFailure" message="Expected values to be strictly equal:&#10;&#10;1 !== 2">
[Error: boom] { code: 'ERR_TEST_FAILURE' }
			</failure>
		</testcase>
	</testsuite>
	<testcase name="skips" time="0.001000" classname="test" file="/repo/delta.test.ts">
		<skipped type="skipped" message="true"/>
	</testcase>
	<testcase name="todo later" time="0.001000" classname="test" file="/repo/delta.test.ts">
		<skipped type="todo" message="true"/>
	</testcase>
	<!-- tests 4 -->
	<!-- suites 1 -->
	<!-- pass 1 -->
	<!-- fail 1 -->
	<!-- cancelled 0 -->
	<!-- skipped 1 -->
	<!-- todo 1 -->
	<!-- duration_ms 20.000000 -->
</testsuites>
`

const passingSummary = `# Node Test Report

## Summary

Test Files: ✅ 2 passes · 2 total
Test Results: ✅ 4 passes · 4 total

Job summary generated at run-time`

const failingSummary = `# Node Test Report

## Summary

Test Files: ❌ 1 passes · 2 total
Test Results: ❌ 1 passes · 4 total

### Failed Tests

- rejects > <bad> & "input" (/repo/gamma.test.ts)

### Skipped Tests

- skips (/repo/delta.test.ts)
- todo later (/repo/delta.test.ts, todo)

Job summary generated at run-time`

describe("JUnit parsing", () => {
  test("counts leaf testcases across multiple files and nested suites", () => {
    assert.deepEqual(parseJUnitResults(passingXml), {
      total: 4,
      passed: 4,
      failed: 0,
      skipped: 0,
      filesTotal: 2,
      filesPassed: 2,
      failures: [],
      skips: [],
    })
  })

  test("counts failures and skips from leaf results, not suite attributes", () => {
    const results = parseJUnitResults(failingXml)
    assert.equal(results.total, 4)
    assert.equal(results.passed, 1)
    assert.equal(results.failed, 1)
    assert.equal(results.skipped, 2)
    assert.equal(results.filesTotal, 2)
    assert.equal(results.filesPassed, 1)
    assert.deepEqual(results.failures, [{ name: 'rejects > <bad> & "input"', file: "/repo/gamma.test.ts" }])
    assert.deepEqual(results.skips, [
      { name: "skips", file: "/repo/delta.test.ts", type: "skipped" },
      { name: "todo later", file: "/repo/delta.test.ts", type: "todo" },
    ])
  })

  test("returns null for non-JUnit documents", () => {
    assert.equal(parseJUnitResults("<html><body>not a junit report</body></html>"), null)
    assert.equal(parseJUnitResults(""), null)
  })
})

describe("summary rendering", () => {
  test("renders the exact passing summary", () => {
    assert.equal(summarize(passingXml), passingSummary)
  })

  test("renders the exact failing summary with failed and skipped tests", () => {
    assert.equal(summarize(failingXml), failingSummary)
  })

  test("warns instead of reporting zero passes for empty results", () => {
    const summary = summarize(`<?xml version="1.0" encoding="utf-8"?>\n<testsuites>\n</testsuites>\n`)
    assert.match(summary, /^# Node Test Report\n/)
    assert.match(summary, /⚠️ No test results/)
    assert.ok(!summary.includes("0 passes"))
    assert.match(summary, /Job summary generated at run-time$/)
  })

  test("warns instead of reporting success for malformed XML", () => {
    const summary = summarize("<html>nope</html>")
    assert.match(summary, /^# Node Test Report\n/)
    assert.match(summary, /⚠️/)
    assert.ok(!summary.includes("passes ·"))
  })
})

describe("entity decoding", () => {
  test("decodes named and numeric XML entities", () => {
    assert.equal(decodeXmlEntities("&lt;a&gt; &amp; &quot;b&quot; &apos;c&apos;"), `<a> & "b" 'c'`)
    assert.equal(decodeXmlEntities("line&#10;break&#x21;"), "line\nbreak!")
    assert.equal(decodeXmlEntities("&unknown;"), "&unknown;")
  })
})

describe("command line", () => {
  test("writes the summary to the output file", (t) => {
    const dir = mkdtempSync(join(tmpdir(), "test-summary-"))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    const input = join(dir, "results.xml")
    const output = join(dir, "summary.md")
    writeFileSync(input, passingXml)
    const result = spawnSync(process.execPath, [scriptPath, input, output], { encoding: "utf8" })
    assert.equal(result.status, 0, result.stderr)
    assert.equal(readFileSync(output, "utf8"), `${passingSummary}\n`)
  })

  test("appends to an existing summary file", (t) => {
    const dir = mkdtempSync(join(tmpdir(), "test-summary-"))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    const input = join(dir, "results.xml")
    const output = join(dir, "summary.md")
    writeFileSync(input, failingXml)
    writeFileSync(output, "existing content\n")
    const result = spawnSync(process.execPath, [scriptPath, input, output], { encoding: "utf8" })
    assert.equal(result.status, 0, result.stderr)
    assert.equal(readFileSync(output, "utf8"), `existing content\n${failingSummary}\n`)
  })

  test("reports a warning when the results file is missing", (t) => {
    const dir = mkdtempSync(join(tmpdir(), "test-summary-"))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    const output = join(dir, "summary.md")
    const result = spawnSync(process.execPath, [scriptPath, join(dir, "missing.xml"), output], { encoding: "utf8" })
    assert.equal(result.status, 0, result.stderr)
    const summary = readFileSync(output, "utf8")
    assert.match(summary, /# Node Test Report/)
    assert.match(summary, /⚠️ Test results could not be read/)
    assert.ok(!summary.includes("0 passes"))
  })

  test("fails with usage when arguments are missing", () => {
    const result = spawnSync(process.execPath, [scriptPath], { encoding: "utf8" })
    assert.equal(result.status, 1)
    assert.match(result.stderr, /Usage:/)
  })
})
