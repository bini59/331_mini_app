/** Canvas 2D로 감열지 영수증 PNG를 만든다. 좌표 계산은 helpers.js `layoutReceipt`가 맡는다. */
import { layoutReceipt, serratedOutline } from "./helpers.js";

const COLORS = { ink: "#1a1917", faint: "#6b675f", paper: "#faf8f2", desk: "#e7e3da", red: "#c53b27" };
export const FONT_STACK =
  '"D2Coding", ui-monospace, "SF Mono", Menlo, Consolas, "Noto Sans Mono CJK KR", "Apple SD Gothic Neo", "Malgun Gothic", "Noto Sans KR", monospace';

const font = (size, bold) => `${bold ? 700 : 400} ${size}px ${FONT_STACK}`;

function tracePolygon(ctx, points) {
  ctx.beginPath();
  points.forEach(([x, y], i) => (i === 0 ? ctx.moveTo(x, y) : ctx.lineTo(x, y)));
  ctx.closePath();
}

function drawPaper(ctx, { width, height, paper }) {
  ctx.fillStyle = COLORS.desk;
  ctx.fillRect(0, 0, width, height);
  ctx.fillStyle = "#d3cdc0";
  for (let y = 7; y < height; y += 14) {
    for (let x = 7; x < width; x += 14) ctx.fillRect(x, y, 1.2, 1.2);
  }

  tracePolygon(ctx, serratedOutline(paper.x, paper.y, paper.w, paper.h));
  ctx.save();
  ctx.shadowColor = "rgba(26, 25, 23, 0.28)";
  ctx.shadowBlur = 28;
  ctx.shadowOffsetY = 12;
  ctx.fillStyle = COLORS.paper;
  ctx.fill();
  ctx.restore();

  ctx.save();
  ctx.clip();
  ctx.fillStyle = "rgba(26, 25, 23, 0.018)";
  for (let y = paper.y; y < paper.y + paper.h; y += 3) ctx.fillRect(paper.x, y, paper.w, 1);
  ctx.restore();
}

function drawStamp(ctx, op) {
  ctx.save();
  ctx.translate(op.x, op.y);
  ctx.rotate((-8 * Math.PI) / 180);
  ctx.globalAlpha = 0.86;
  ctx.strokeStyle = COLORS.red;
  ctx.fillStyle = COLORS.red;
  ctx.lineWidth = 3;
  ctx.strokeRect(-op.w / 2, -op.h / 2, op.w, op.h);
  ctx.lineWidth = 1;
  ctx.strokeRect(-op.w / 2 + 5, -op.h / 2 + 5, op.w - 10, op.h - 10);
  ctx.textAlign = "center";
  ctx.font = font(10, true);
  ctx.fillText(`GITHUB MART ${op.year}`, 0, -20);
  ctx.font = font(op.size, true);
  ctx.fillText(op.label, 0, 2);
  ctx.font = font(10, true);
  ctx.fillText("위 내역을 확인함", 0, 23);
  ctx.restore();
}

export function drawReceipt(ctx, layout) {
  drawPaper(ctx, layout);
  ctx.textBaseline = "middle";
  for (const op of layout.ops) {
    ctx.fillStyle = COLORS.ink;
    ctx.strokeStyle = COLORS.ink;
    switch (op.op) {
      case "text":
        ctx.fillStyle = COLORS[op.color];
        ctx.font = font(op.size, op.bold);
        ctx.textAlign = op.align;
        ctx.fillText(op.text, op.x, op.y);
        break;
      case "box":
      case "rect":
        ctx.fillRect(op.x, op.y, op.w, op.h);
        break;
      case "rule":
        if (op.kind === "double") {
          ctx.fillRect(op.x, op.y - 2.5, op.w, 1.5);
          ctx.fillRect(op.x, op.y + 1.5, op.w, 1.5);
        } else {
          for (let x = op.x; x < op.x + op.w; x += 8) ctx.fillRect(x, op.y, Math.min(5, op.x + op.w - x), 1.2);
        }
        break;
      case "bar":
        ctx.lineWidth = 1;
        ctx.strokeRect(op.x + 0.5, op.y + 0.5, op.w - 1, op.h - 1);
        ctx.fillRect(op.x, op.y, op.fill, op.h);
        break;
      case "dot":
        ctx.beginPath();
        ctx.arc(op.x, op.y, op.on ? op.r : 1.2, 0, Math.PI * 2);
        ctx.fillStyle = op.on ? COLORS.ink : "#b9b4a8";
        ctx.fill();
        break;
      case "stamp":
        drawStamp(ctx, op);
        break;
    }
  }
}

/** 행 모델 → 2x PNG Blob. */
export async function renderReceiptPng(model, scale = 2) {
  const canvas = document.createElement("canvas");
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("canvas unavailable");
  const layout = layoutReceipt(model, (text, size, bold) => {
    ctx.font = font(size, bold);
    return ctx.measureText(text).width;
  });
  canvas.width = layout.width * scale;
  canvas.height = layout.height * scale;
  ctx.scale(scale, scale);
  drawReceipt(ctx, layout);
  return new Promise((resolve, reject) => {
    canvas.toBlob((blob) => (blob ? resolve(blob) : reject(new Error("toBlob failed"))), "image/png");
  });
}
