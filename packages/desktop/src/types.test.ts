import assert from "node:assert/strict";
import { test } from "node:test";
import {
  KNOWN_EXECUTION_STATES,
  TERMINAL_EXECUTION_STATES,
  buildStateFilters,
  isActiveExecution,
  isPendingExecution,
  matchesStateFilter,
  stateLabel,
} from "./types.js";

/**
 * 这些判定以前是手抄的状态名列表，client 改一次就漂一次。
 * 现在真源是 `@allin-ai/agentkit-client/protocol` 的 CLIENT_EVENT_TYPES，
 * 下面的断言就是「别再退回手抄」的护栏。
 */

test("活跃判定是「不在终态集合里」，新增中间态自动算活跃", () => {
  for (const state of ["received", "running", "awaiting_approval", "progress"]) {
    assert.equal(isActiveExecution(state), true, `${state} 应算活跃`);
  }
  for (const state of ["done", "failed", "cancelled", "rejected", "recovery_required"]) {
    assert.equal(isActiveExecution(state), false, `${state} 应算终态`);
  }
});

test("rejected 必须算终态（手抄活跃态时漏过它）", () => {
  // 旧实现只认 received/awaiting_approval/running，被拒绝的执行会永远显示「进行中」。
  assert.equal(isActiveExecution("rejected"), false);
  assert.equal(TERMINAL_EXECUTION_STATES.has("rejected"), true);
});

test("空状态不算活跃，也不该被任何具体状态筛中", () => {
  assert.equal(isActiveExecution(undefined), false);
  assert.equal(isActiveExecution(""), false);
  assert.equal(isPendingExecution(undefined), false);
  for (const state of KNOWN_EXECUTION_STATES) {
    assert.equal(
      matchesStateFilter({ state: undefined }, { kind: "state", state }),
      false,
      `空状态不该命中 ${state}`,
    );
  }
});

test("终态集合是 CLIENT_EVENT_TYPES 的真子集，不能把全部状态都当终态", () => {
  for (const state of TERMINAL_EXECUTION_STATES) {
    assert.ok(
      (KNOWN_EXECUTION_STATES as readonly string[]).includes(state),
      `${state} 不在协议的事件类型里，桌面端不该自己发明状态`,
    );
  }
  assert.ok(TERMINAL_EXECUTION_STATES.size < KNOWN_EXECUTION_STATES.length);
});

test("筛选项覆盖全部协议状态，且 count 与实际条数一致", () => {
  const executions = [
    { state: "running" },
    { state: "running" },
    { state: "awaiting_approval" },
    { state: "done" },
    { state: "failed" },
  ];
  const options = buildStateFilters(executions);
  // 每个协议状态都有一项 —— client 加状态，筛选栏自动跟着多一项。
  for (const state of KNOWN_EXECUTION_STATES) {
    assert.ok(
      options.some((option) => option.filter.kind === "state" && option.filter.state === state),
      `缺少 ${state} 的筛选项`,
    );
  }
  const countOf = (key: string) => options.find((option) => option.key === key)?.count;
  assert.equal(countOf("all"), 5);
  assert.equal(countOf("active"), 3);
  assert.equal(countOf("state:running"), 2);
  assert.equal(countOf("state:awaiting_approval"), 1);
  assert.equal(countOf("state:done"), 1);
  // 表里没有的状态 count 为 0，UI 据此把它灰掉。
  assert.equal(countOf("state:rejected"), 0);
});

test("不提供与具体状态重复的语义筛选项", () => {
  // 「等待审批」曾是个语义项，但 awaiting_approval 本身就在协议事件表里，
  // 两者会渲染成两个一样、筛出来也一样的 chip。
  const options = buildStateFilters([{ state: "awaiting_approval" }]);
  const targets = options
    .filter((option) => option.filter.kind === "state")
    .map((option) => (option.filter as { state: string }).state);
  assert.deepEqual(targets, [...new Set(targets)], "筛选项里有重复的目标状态");
  assert.equal(
    options.filter((option) => option.key === "approval").length,
    0,
    "不该再有独立的「等待审批」语义项",
  );
});

test("空列表时所有具体筛选项 count 为 0，只有「全部」可用", () => {
  const options = buildStateFilters([]);
  assert.equal(options.find((option) => option.key === "all")?.count, 0);
  assert.ok(
    options.filter((option) => option.key !== "all").every((option) => option.count === 0),
  );
});

test("筛选与判定用同一套语义，不会出现「点了空表」", () => {
  const executions = [
    { state: "running" },
    { state: "awaiting_approval" },
    { state: "done" },
  ];
  for (const option of buildStateFilters(executions)) {
    const matched = executions.filter((exec) => matchesStateFilter(exec, option.filter));
    assert.equal(
      matched.length,
      option.count,
      `选项 ${option.key} 的 count 与实际筛选结果不符`,
    );
  }
});

test("等待审批是跨状态语义，能命中多个审批类状态", () => {
  assert.equal(isPendingExecution("awaiting_approval"), true);
  assert.equal(isPendingExecution("tool_pending"), true);
  assert.equal(isPendingExecution("running"), false);
});

test("状态标签有中文，未收录的原样显示事件名", () => {
  assert.equal(stateLabel("running"), "执行中");
  assert.equal(stateLabel("awaiting_approval"), "等待审批");
  assert.equal(stateLabel(undefined), "—");
  // client 将来加的状态不该显示成空白或 undefined。
  assert.equal(stateLabel("brand_new_state"), "brand_new_state");
});

test("筛选项按「全部 → 进行中 → 各具体状态（活跃在前）」排序", () => {
  const options = buildStateFilters([]);
  const orders = options.map((option) => option.order);
  assert.deepEqual(orders, [...orders].sort((a, b) => a - b), "筛选项顺序不是升序");
  assert.equal(options[0]?.key, "all");
  assert.equal(options[1]?.key, "active");
  // 第一个具体状态应当是非终态（received），终态排在后面。
  const firstConcrete = options[2];
  assert.equal(firstConcrete?.filter.kind === "state" && firstConcrete.filter.state, "received");
});

test("全部筛选保留所有执行，包括状态为空的", () => {
  const rows = [{ state: "running" }, { state: undefined }];
  assert.equal(rows.filter((row) => matchesStateFilter(row, { kind: "all" })).length, 2);
  assert.equal(rows.filter((row) => matchesStateFilter(row, { kind: "active" })).length, 1);
});
