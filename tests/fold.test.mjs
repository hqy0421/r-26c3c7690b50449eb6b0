import assert from "node:assert/strict";
import test from "node:test";
import { waterCycle } from "../fixtures/water-cycle.mjs";
import { validate, withFolds, clampFoldsToPaper } from "../src/model/document.mjs";
import { buildScene } from "../src/geometry/scene.mjs";
import { clipMarkToBelt, clipSegmentToBelt, foldIssues } from "../src/geometry/fold.mjs";
import { inspectPage } from "../src/preflight/check.mjs";
import { exportSheet, svgPage } from "../src/output/svg.mjs";
import { decodeDraft, encodeDraft } from "../src/storage/drafts.mjs";

const point = (x, y) => ({ x, y });
const line = (id, points, crossings) => ({ id, kind: "line", name: id, points, pattern: "solid", width: 1.4, crossings });
const cell = (id, x, y, cells = [1]) => ({ id, kind: "braille", name: id, x, y, cells });
const symbol = (id, x, y, size = 10) => ({ id, kind: "symbol", name: id, x, y, shape: "ring", size });
const docWith = (folds, ...objects) => validate({ ...waterCycle(), legend: [], folds, objects });
const hFold = (axis = 60, safety = 4) => ({ id: "fold-h", orientation: "horizontal", axis, safety });
const vFold = (axis = 60, safety = 4) => ({ id: "fold-v", orientation: "vertical", axis, safety });
const codes = doc => inspectPage(doc, buildScene(doc)).map(issue => [issue.code, issue.ids[0]]);

test("没有折痕的旧工作稿仍可校验，场景带空折痕层", () => {
  const doc = validate(waterCycle());
  assert.deepEqual(doc.folds, undefined);
  const scene = buildScene(doc);
  assert.deepEqual(scene.folds, []);
  assert.deepEqual(scene.crossings, []);
  assert.deepEqual(foldIssues(doc, scene), []);
  assert.deepEqual(decodeDraft(encodeDraft(doc)), doc);
});

test("斜凸线中段穿入安全带会被标出，完全在带外的凸线不报警", () => {
  const crossing = line("slant", [point(20, 40), point(100, 80)]);
  const clear = line("clear", [point(20, 20), point(100, 30)]);
  const doc = docWith([hFold(60)], crossing, clear);
  assert.deepEqual(codes(doc), [["fold", "slant"]]);
});

test("凸线在教师指定的跨点窗口内放行，偏离窗口仍报警", () => {
  const points = [point(20, 40), point(100, 80)];
  const allowed = docWith([hFold(60)], line("ok", points, [{ fold: "fold-h", at: 60 }]));
  assert.deepEqual(codes(allowed), []);
  const offWindow = docWith([hFold(60)], line("bad", points, [{ fold: "fold-h", at: 30 }]));
  assert.deepEqual(codes(offWindow), [["fold", "bad"]]);
});

test("放行只对真正跨越折痕的线段有效，沿折痕贴行不享受放行", () => {
  const parallel = line("along", [point(20, 60.5), point(100, 60.5)], [{ fold: "fold-h", at: 60 }]);
  const doc = docWith([hFold(60)], parallel);
  assert.deepEqual(codes(doc), [["fold", "along"]]);
});

test("虚线跨轴的一笔被弧长切碎时，原始折线上的合规跨点仍整线放行", () => {
  const dashed = { id: "dash", kind: "line", name: "dash", pattern: "dashed", width: 1.4,
    points: [point(98, 58), point(98, 108)], crossings: [{ fold: "fold-h", at: 98 }] };
  const allowed = docWith([hFold(70)], dashed);
  assert.deepEqual(codes(allowed), []);
  const wrong = docWith([hFold(70)], { ...dashed, crossings: [{ fold: "fold-h", at: 20 }] });
  assert.deepEqual(codes(wrong), [["fold", "dash"]]);
});

test("同一盲文格凸点分到竖折两侧报 fold-cell，整格在一侧仅按侵带报 fold", () => {
  const split = cell("split", 58, 30, [1 | (1 << 3)]); // 第1点和第4点，分列左右
  const intact = cell("intact", 62, 30, [1]); // 整格在竖折右侧，但凸点进入安全带
  const doc = docWith([vFold(60)], split, intact);
  const found = inspectPage(doc, buildScene(doc));
  assert.ok(found.some(issue => issue.code === "fold-cell" && issue.ids[0] === "split"));
  assert.ok(found.some(issue => issue.code === "fold" && issue.ids[0] === "intact"));
  assert.ok(!found.some(issue => issue.code === "fold-cell" && issue.ids[0] === "intact"));
});

test("横折把同一格上下点分到两侧时识别为跨折盲文格", () => {
  const upDown = cell("ud", 30, 58, [1 | (1 << 2)]); // 第1点和第2点，分列上下
  const doc = docWith([hFold(60)], upDown);
  assert.ok(codes(doc).some(([code]) => code === "fold-cell"));
});

test("触符压在安全带上报 fold，移出后通过", () => {
  const onBelt = symbol("on", 40, 60);
  const offBelt = symbol("off", 40, 20);
  const doc = docWith([hFold(60)], onBelt, offBelt);
  const foldOnly = codes(doc).filter(([code]) => code.startsWith("fold"));
  assert.deepEqual(foldOnly, [["fold", "on"]]);
});

test("线段裁剪在带外返回空，在带内给出沿折方向范围", () => {
  const fold = hFold(60, 4);
  const mark = { a: point(20, 40), b: point(100, 80), radius: 0.7 };
  const segment = clipMarkToBelt(mark, fold);
  // 带边 y∈[55.3, 64.7]，斜线段对应 x 约 50.6–69.4
  assert.ok(segment.lo > 48 && segment.lo < 53, "lower along bound " + segment.lo);
  assert.ok(segment.hi > 67 && segment.hi < 72, "upper along bound " + segment.hi);
  const outside = clipSegmentToBelt(point(0, 10), point(20, 12), fold);
  assert.equal(outside, null);
});

test("折痕校验拒绝越界轴位、超宽安全带、重复身份和悬空跨点", () => {
  assert.throws(() => docWith([{ id: "x", orientation: "horizontal", axis: 4, safety: 4 }]), /留白/);
  assert.throws(() => docWith([hFold(60, 40)]), /安全带/);
  const dup = [hFold(60), { ...hFold(80) }];
  assert.throws(() => docWith(dup), /折痕身份/);
  const dangling = line("l", [point(20, 40), point(100, 80)], [{ fold: "missing", at: 60 }]);
  assert.throws(() => docWith([hFold(60)], dangling), /跨折点/);
  assert.throws(() => docWith([hFold(60)], line("l", [point(20, 40), point(100, 80)],
    [{ fold: "fold-h", at: 50 }, { fold: "fold-h", at: 70 }])), /一个跨点/);
});

test("withFolds 删除折痕时清理凸线上对它的跨点", () => {
  const object = line("l", [point(20, 40), point(100, 80)], [{ fold: "fold-h", at: 60 }]);
  const doc = docWith([hFold(60)], object);
  const cleaned = withFolds(doc, []);
  assert.deepEqual(cleaned.folds, []);
  assert.deepEqual(cleaned.objects[0].crossings, []);
});

test("纸张缩小时折痕轴位被收回新的可印区域，旧稿仍可校验", () => {
  const doc = docWith([hFold(170)], line("l", [point(20, 40), point(100, 80)]));
  const clamped = clampFoldsToPaper(doc, { width: 120, height: 100, margin: 8 });
  assert.equal(clamped.folds[0].axis, 92);
  assert.doesNotThrow(() => validate(clamped));
  const vertical = clampFoldsToPaper(docWith([vFold(140)]), { width: 100, height: 100, margin: 10 });
  assert.equal(vertical.folds[0].axis, 90);
});

test("有折痕问题时阻止下载，处理后可导出且正式稿不含折痕带", () => {
  const bad = docWith([hFold(60)], line("slant", [point(20, 40), point(100, 80)]));
  assert.throws(() => exportSheet(bad), /问题/);
  const good = docWith([hFold(60)], line("ok", [point(20, 40), point(100, 80)], [{ fold: "fold-h", at: 60 }]));
  const sheet = exportSheet(good);
  assert.doesNotMatch(sheet, /fold-band|fold-axis|fold-crossing|fold-layer/);
  const board = svgPage(good.title, buildScene(good), { editor: true });
  assert.match(board, /fold-band/);
  assert.match(board, /fold-crossing/);
});
