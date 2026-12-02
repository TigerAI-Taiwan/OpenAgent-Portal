// SPDX-License-Identifier: LicenseRef-TigerAI-SUL-Draft
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import ts from "typescript";

function* sources(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory() && !["test", "tests", "__tests__"].includes(entry.name)) yield* sources(path);
    if (entry.isFile() && /\.(?:[cm]?[jt]s|[jt]sx)$/.test(entry.name) && !/\.(?:test|spec)\./.test(entry.name)) yield path;
  }
}

function unwrap(node) {
  while (node && (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) ||
    ts.isTypeAssertionExpression(node) || ts.isNonNullExpression(node) || ts.isSatisfiesExpression(node))) {
    node = node.expression;
  }
  return node;
}

function memberName(node) {
  if (ts.isPropertyAccessExpression(node)) return node.name.text;
  if (ts.isElementAccessExpression(node) && ts.isStringLiteral(node.argumentExpression)) return node.argumentExpression.text;
}

function violations(path, code) {
  const file = ts.createSourceFile(path, code, ts.ScriptTarget.Latest, true);
  const errors = [];
  function checkKey(key) {
    if (!key) return;
    let seq = false;
    let room = false;
    function inspect(node) {
      if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "sourceKey") return;
      const name = ts.isIdentifier(node) ? node.text : memberName(node);
      if (name === "seq") seq = true;
      if (name === "roomId" || name === "room_id" || name === "room") room = true;
      ts.forEachChild(node, inspect);
    }
    inspect(key);
    if (seq && !room) {
      const { line, character } = file.getLineAndCharacterOfPosition(key.getStart(file));
      errors.push(`${path}:${line + 1}:${character + 1} 使用 sourceKey(roomId, seq) 作為原話位置的 key。`);
    }
  }

  function checkConstructor(node) {
    const kind = node.expression.getText(file);
    if (kind !== "Map" && kind !== "Set") return;
    const input = unwrap(node.arguments?.[0]);
    if (!input) return;
    const checkItem = (item) => {
      const value = unwrap(item);
      checkKey(kind === "Map" && ts.isArrayLiteralExpression(value) ? value.elements[0] : value);
    };
    if (ts.isArrayLiteralExpression(input)) {
      input.elements.forEach(checkItem);
    } else if (ts.isCallExpression(input) && memberName(input.expression) === "map") {
      const callback = unwrap(input.arguments[0]);
      if (!callback || (!ts.isArrowFunction(callback) && !ts.isFunctionExpression(callback))) return;
      if (!ts.isBlock(callback.body)) {
        checkItem(callback.body);
        return;
      }
      function checkReturns(child) {
        if (ts.isReturnStatement(child) && child.expression) checkItem(child.expression);
        if (!ts.isFunctionLike(child)) ts.forEachChild(child, checkReturns);
      }
      checkReturns(callback.body);
    } else {
      checkKey(input);
    }
  }

  function visit(node) {
    if (ts.isNewExpression(node)) checkConstructor(node);
    if (ts.isCallExpression(node) && ["get", "has", "set", "add"].includes(memberName(node.expression))) {
      checkKey(node.arguments[0]);
    }
    ts.forEachChild(node, visit);
  }
  visit(file);
  return errors;
}

test("Brain and Knowledge use composite source keys", () => {
  const errors = ["../brain/", "../knowledge/"].flatMap((dir) =>
    [...sources(fileURLToPath(new URL(dir, import.meta.url)))].flatMap((path) =>
      violations(path, readFileSync(path, "utf8"))));
  assert.deepEqual(errors, []);
});

test("source key guard flags seq-only keys and accepts sourceKey", () => {
  const broken = [
    "new Map(rows.map((row) => [row.seq, row]));",
    "new Map(rows.map(({ seq }) => { return [String(seq), seq] as const; }));",
    "new Map([[seq, row]]);",
    "new Set(rows.map((row) => row.seq));",
    "new Set([seq]);",
    "index.get((row.seq));",
    'index.has(row["seq"]);',
    "index.set(seq, row);",
    "seen.add(seq);",
  ];
  const errors = violations("broken.ts", broken.join("\n"));
  assert.equal(errors.length, broken.length);
  for (const [index, error] of errors.entries()) {
    assert.match(error, new RegExp(`^broken\\.ts:${index + 1}:\\d+ .*sourceKey`));
  }
  assert.deepEqual(violations("safe.ts", `
    new Map(rows.map((row) => [sourceKey(row.room_id, row.seq), row.seq]));
    new Map([[sourceKey(roomId, seq), row.seq]]);
    new Set(rows.map((row) => sourceKey(row.roomId, row.seq)));
    index.get(sourceKey(roomId, seq));
    index.has(sourceKey(roomId, seq));
    index.set(otherKey, row.seq);
    db.get(roomId, seq);
    // index.get(row.seq);
    const literal = "index.get(row.seq)";
  `), []);
});
