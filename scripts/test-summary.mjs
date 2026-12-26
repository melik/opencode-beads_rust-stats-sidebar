// Generates the "Test Report" job summary from JUnit XML test results.
// Dependency-free; the pure parsing/formatting functions are exported for
// unit tests.
//
// Usage: node scripts/test-summary.mjs <junit-xml-file> <summary-output-file>
// The summary is appended to <summary-output-file> (for example the file named
// by $GITHUB_STEP_SUMMARY).
import { appendFileSync, readFileSync } from "node:fs"
import { pathToFileURL } from "node:url"

const XML_ENTITIES = new Map([
  ["amp", "&"],
  ["lt", "<"],
  ["gt", ">"],
  ["quot", '"'],
  ["apos", "'"],
])

const TESTCASE_TAG = "<testcase"
const TESTCASE_CLOSE = "</testcase>"

export function decodeXmlEntities(text) {
  return text.replace(/&(#(?:[xX][0-9a-fA-F]+|\d+)|[a-zA-Z]+);/g, (match, entity) => {
    if (entity.startsWith("#")) {
      const hex = entity[1] === "x" || entity[1] === "X"
      const code = Number.parseInt(entity.slice(hex ? 2 : 1), hex ? 16 : 10)
      return Number.isNaN(code) ? match : String.fromCodePoint(code)
    }
    return XML_ENTITIES.get(entity) ?? match
  })
}

function parseAttributes(tagBody) {
  const attributes = {}
  for (const match of tagBody.matchAll(/([\w:-]+)="([^"]*)"/g)) {
    attributes[match[1]] = decodeXmlEntities(match[2])
  }
  return attributes
}

// Returns the body and end index of the tag starting at tagStart, honoring
// quoted attribute values. Some JUnit reporters leave ">" unescaped inside
// attribute values, so a naive [^>]* scan would cut tags short.
function readTag(source, tagStart) {
  let quote = null
  for (let index = tagStart + 1; index < source.length; index += 1) {
    const char = source[index]
    if (quote !== null) {
      if (char === quote) quote = null
    } else if (char === '"' || char === "'") {
      quote = char
    } else if (char === ">") {
      return { body: source.slice(tagStart + 1, index), end: index }
    }
  }
  return null
}

function isTagNameBoundary(char) {
  return char === " " || char === "\t" || char === "\n" || char === "\r" || char === "/" || char === ">"
}

// Counts leaf <testcase> elements rather than suite tests= attributes: nested
// suites repeat their children in the parent counters, so only testcases give
// reliable totals. Returns null when the document is not a JUnit report.
export function parseJUnitResults(xml) {
  if (typeof xml !== "string" || !/<testsuites[\s>]/.test(xml)) return null

  const tests = []
  let cursor = 0
  while (cursor < xml.length) {
    const tagStart = xml.indexOf(TESTCASE_TAG, cursor)
    if (tagStart === -1) break
    if (!isTagNameBoundary(xml[tagStart + TESTCASE_TAG.length])) {
      cursor = tagStart + TESTCASE_TAG.length
      continue
    }
    const tag = readTag(xml, tagStart)
    if (tag === null) break
    const attributes = parseAttributes(tag.body)
    let children = ""
    let next = tag.end + 1
    if (!/\/\s*$/.test(tag.body)) {
      const close = xml.indexOf(TESTCASE_CLOSE, next)
      children = close === -1 ? xml.slice(next) : xml.slice(next, close)
      next = close === -1 ? xml.length : close + TESTCASE_CLOSE.length
    }
    const skippedStart = children.indexOf("<skipped")
    const skippedTag = skippedStart === -1 ? null : readTag(children, skippedStart)
    tests.push({
      name: attributes.name ?? "",
      // Vitest omits the file attribute by default and puts the relative file
      // path in classname; Node's reporter sets file explicitly.
      file: attributes.file || attributes.classname || "",
      failed: "failure" in attributes || /<failure[\s/>]/.test(children),
      skipped: skippedStart !== -1,
      skipType: skippedTag === null ? "" : (parseAttributes(skippedTag.body).type ?? ""),
    })
    cursor = next
  }

  const files = new Map()
  const failures = []
  const skips = []
  let failed = 0
  let skipped = 0
  for (const test of tests) {
    if (test.file !== "") {
      const counts = files.get(test.file) ?? { failed: 0 }
      if (test.failed) counts.failed += 1
      files.set(test.file, counts)
    }
    if (test.failed) {
      failed += 1
      failures.push({ name: test.name, file: test.file })
    } else if (test.skipped) {
      skipped += 1
      skips.push({ name: test.name, file: test.file, type: test.skipType })
    }
  }

  const fileCounts = [...files.values()]
  return {
    total: tests.length,
    passed: tests.length - failed - skipped,
    failed,
    skipped,
    filesTotal: fileCounts.length,
    filesPassed: fileCounts.filter((counts) => counts.failed === 0).length,
    failures,
    skips,
  }
}

function formatEntry(name, file, note = "") {
  const detail = [file, note].filter(Boolean).join(", ")
  return detail ? `- ${name} (${detail})` : `- ${name}`
}

export function renderSummary(results) {
  const lines = [
    "# Test Report",
    "",
    "## Summary",
    "",
    `Test Files: ${results.filesPassed === results.filesTotal ? "✅" : "❌"} ${results.filesPassed} passes · ${results.filesTotal} total`,
    `Test Results: ${results.failed === 0 ? "✅" : "❌"} ${results.passed} passes · ${results.total} total`,
  ]
  if (results.failures.length > 0) {
    lines.push("", "### Failed Tests", "")
    for (const failure of results.failures) lines.push(formatEntry(failure.name, failure.file))
  }
  if (results.skips.length > 0) {
    lines.push("", "### Skipped Tests", "")
    for (const skip of results.skips) lines.push(formatEntry(skip.name, skip.file, skip.type === "todo" ? "todo" : ""))
  }
  lines.push("", "Job summary generated at run-time")
  return lines.join("\n")
}

function renderUnavailable(reason) {
  return [
    "# Test Report",
    "",
    "## Summary",
    "",
    `⚠️ ${reason}`,
    "",
    "Job summary generated at run-time",
  ].join("\n")
}

export function summarize(xml) {
  const results = parseJUnitResults(xml)
  if (results === null) return renderUnavailable("Test results could not be parsed as JUnit XML.")
  if (results.total === 0) return renderUnavailable("No test results were found in the JUnit report.")
  return renderSummary(results)
}

function isMainModule() {
  const entry = process.argv[1]
  return typeof entry === "string" && entry !== "" && import.meta.url === pathToFileURL(entry).href
}

function main(argv) {
  const [input, output] = argv
  if (input === undefined || output === undefined) {
    console.error("Usage: node scripts/test-summary.mjs <junit-xml-file> <summary-output-file>")
    process.exitCode = 1
    return
  }
  let markdown
  try {
    markdown = summarize(readFileSync(input, "utf8"))
  } catch {
    markdown = renderUnavailable(`Test results could not be read: ${input}`)
  }
  appendFileSync(output, `${markdown}\n`)
}

if (isMainModule()) {
  main(process.argv.slice(2))
}
