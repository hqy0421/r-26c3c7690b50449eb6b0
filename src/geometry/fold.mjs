import { DOTS, foldLabel } from "../model/document.mjs";

const EPSILON = 1e-7;

// 折痕坐标系：across 是垂直折痕的方向（侵入安全带的方向），along 是沿折痕的方向。
export function foldCoords(point, fold) {
  return fold.orientation === "horizontal"
    ? { across: point.y, along: point.x }
    : { across: point.x, along: point.y };
}

// 把一条笔画（含圆头半径）裁到折痕安全带，返回带内沿折范围；完全在带外返回 null。
export function clipMarkToBelt(mark, fold) {
  const { a, b, radius } = mark;
  const start = foldCoords(a, fold);
  const end = foldCoords(b, fold);
  const edge = fold.safety + radius;
  const lo = fold.axis - edge;
  const hi = fold.axis + edge;
  if (Math.min(start.across, end.across) >= hi - EPSILON || Math.max(start.across, end.across) <= lo + EPSILON) {
    return null;
  }
  const span = end.across - start.across;
  const enter = span === 0 ? 0 : Math.min(1, Math.max(0, (lo - start.across) / span));
  const leave = span === 0 ? 1 : Math.min(1, Math.max(0, (hi - start.across) / span));
  const at = ratio => start.along + (end.along - start.along) * ratio;
  return { lo: Math.min(at(enter), at(leave)), hi: Math.max(at(enter), at(leave)) };
}

// 兼容裸点的外部辅助。
export function clipSegmentToBelt(a, b, fold) {
  return clipMarkToBelt({ a, b, radius: Math.max(a.radius ?? 0, b.radius ?? 0) }, fold);
}

function permitAt(object, fold) {
  const permit = object.crossings?.find(item => item.fold === fold.id);
  return permit ? permit.at : null;
}

// 笔画（含圆头半径）是否真正越过折轴；平行贴行返回 false，不享受放行。
function crossesAxis(mark, fold) {
  const start = foldCoords(mark.a, fold);
  const end = foldCoords(mark.b, fold);
  const reach = mark.radius;
  return Math.min(start.across, end.across) - reach < fold.axis - EPSILON
    && Math.max(start.across, end.across) + reach > fold.axis + EPSILON;
}

// 笔画与折轴的交点在沿折方向的坐标；平行（无跨轴）返回 null。
function axisCrossingAlong(mark, fold) {
  if (!crossesAxis(mark, fold)) return null;
  const start = foldCoords(mark.a, fold);
  const end = foldCoords(mark.b, fold);
  const span = end.across - start.across;
  if (span === 0) return null;
  return start.along + (fold.axis - start.across) / span * (end.along - start.along);
}

// 仅当笔画真正跨轴、且折轴交点落在教师指定跨点的容差内才放行。
function permitCovers(mark, fold, at) {
  if (at === null) return false;
  const crossing = axisCrossingAlong(mark, fold);
  if (crossing === null) return false;
  const tolerance = fold.safety + mark.radius;
  return Math.abs(crossing - at) <= tolerance + EPSILON;
}

// 整条凸线（基于原始折线，含虚线被弧长切碎的情况）在该折上合规过轴的沿折位置集合。
function permittedCrossings(object, fold, at) {
  if (at === null) return [];
  const radius = object.width / 2;
  return object.points.slice(1).flatMap((b, i) => {
    const edge = { a: object.points[i], b, radius };
    const crossing = clipMarkToBelt(edge, fold) !== null ? axisCrossingAlong(edge, fold) : null;
    return crossing !== null && Math.abs(crossing - at) <= fold.safety + radius + EPSILON ? [crossing] : [];
  });
}

function lineViolation(group, object, fold) {
  const at = permitAt(object, fold);
  const crossings = permittedCrossings(object, fold, at);
  for (const mark of group.ink) {
    const segment = clipMarkToBelt(mark, fold);
    if (segment === null) continue;
    // 碎片自身合规过轴，或其带内沿折范围落在原始折线某个合规过轴位置（虚线被切碎的情形），才放行。
    if (permitCovers(mark, fold, at)) continue;
    if (crossings.some(value => segment.lo - EPSILON <= value && segment.hi + EPSILON >= value)) continue;
    return true;
  }
  return false;
}

// 同一盲文格（cell）的凸点被折痕分到两侧，意味着摸读时一个点被折毁。
function splitBrailleCell(object, fold) {
  for (let index = 0; index < object.cells.length; index++) {
    const mask = object.cells[index];
    if (!mask) continue;
    const sides = new Set();
    for (let bit = 0; bit < 6; bit++) {
      if (!(mask & (1 << bit))) continue;
      const point = {
        x: object.x + index * DOTS.advance + Math.floor(bit / 3) * DOTS.pitch,
        y: object.y + (bit % 3) * DOTS.pitch
      };
      const { across } = foldCoords(point, fold);
      if (across < fold.axis - EPSILON) sides.add(-1);
      else if (across > fold.axis + EPSILON) sides.add(1);
    }
    if (sides.size > 1) return true;
  }
  return false;
}

function intrudesBelt(group, fold) {
  return group.ink.some(mark => clipMarkToBelt(mark, fold) !== null);
}

export function foldIssues(doc, scene) {
  const folds = doc.folds ?? [];
  if (!folds.length) return [];
  const objects = new Map(doc.objects.map(object => [object.id, object]));
  const issues = [];
  for (const fold of folds) {
    for (const group of scene.groups) {
      if (!group.bounds) continue;
      const object = objects.get(group.id);
      if (!object) continue; // 页底图例不参与折痕判定
      if (object.kind === "line") {
        if (lineViolation(group, object, fold)) {
          issues.push({ code: "fold", ids: [group.id], fold: fold.id,
            message: group.name + "穿过" + foldLabel(fold) + "的安全带；请移开，或在允许的跨点放行。" });
        }
      } else if (object.kind === "braille") {
        if (splitBrailleCell(object, fold)) {
          issues.push({ code: "fold-cell", ids: [group.id], fold: fold.id,
            message: group.name + "有盲文格的凸点被" + foldLabel(fold) + "分到两侧，整格会被折毁。" });
        } else if (intrudesBelt(group, fold)) {
          issues.push({ code: "fold", ids: [group.id], fold: fold.id,
            message: group.name + "的凸点进入" + foldLabel(fold) + "的安全带。" });
        }
      } else if (intrudesBelt(group, fold)) {
        issues.push({ code: "fold", ids: [group.id], fold: fold.id,
          message: group.name + "压在" + foldLabel(fold) + "的安全带上。" });
      }
    }
  }
  return issues;
}
