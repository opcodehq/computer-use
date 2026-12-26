/** A walkthrough is a screen recording with named, timed chapters and the checks
 * the agent made along the way. The clock is the recording's own: a chapter starts
 * at the frame being written when it was declared, so times stay right however long
 * the agent spent thinking in between. */
export type Chapter = {
  index: number;
  title: string;
  startSeconds: number;
  endSeconds: number;
  /** `step` is something done; `passed` and `failed` are the agent's own verdicts. */
  status: "step" | "passed" | "failed";
  note?: string;
};
export type Walkthrough = {
  id: string;
  title: string;
  state: "recording" | "completed" | "failed";
  createdAt: string;
  durationSeconds: number;
  width: number;
  height: number;
  fps: number;
  chapters: Chapter[];
  summary: { steps: number; passed: number; failed: number };
  /** Checks are the agent's judgement of what it saw, not an independent test. */
  judgedBy: "agent";
  error?: string;
};
export type Pointer = {
  x: number;
  y: number;
  /** Recent clicks, newest last, with their age in milliseconds. */
  clicks: { x: number; y: number; ageMs: number }[];
};
export const rippleMs = 450;

/** Tip first. Drawn at 1280 pixels wide and scaled with the picture. */
const dart = [
  [0, 0],
  [6.4, 19],
  [9.8, 10.9],
  [18.2, 7.8],
] as const;
/** Distance from a point to the dart's edge, negative inside it. */
function dartDistance(x: number, y: number) {
  let nearest = Infinity,
    inside = false;
  for (let i = 0, j = dart.length - 1; i < dart.length; j = i++) {
    const [ax, ay] = dart[i]!,
      [bx, by] = dart[j]!;
    const ex = bx - ax,
      ey = by - ay;
    const t = Math.max(
      0,
      Math.min(1, ((x - ax) * ex + (y - ay) * ey) / (ex * ex + ey * ey)),
    );
    nearest = Math.min(nearest, Math.hypot(x - ax - ex * t, y - ay - ey * t));
    if (ay > y !== by > y && x < (ex * (y - ay)) / ey + ax) inside = !inside;
  }
  return inside ? -nearest : nearest;
}
/** Captures hold no cursor, so the recording draws one, and a ring where it clicked. */
export function drawPointer(
  pixels: Buffer,
  width: number,
  height: number,
  pointer: Pointer,
) {
  const scale = Math.max(1, Math.min(3, width / 1280));
  const put = (
    x: number,
    y: number,
    r: number,
    g: number,
    b: number,
    a = 1,
  ) => {
    if (x < 0 || y < 0 || x >= width || y >= height) return;
    const i = (y * width + x) * 3;
    pixels[i] = pixels[i]! * (1 - a) + r * a;
    pixels[i + 1] = pixels[i + 1]! * (1 - a) + g * a;
    pixels[i + 2] = pixels[i + 2]! * (1 - a) + b * a;
  };
  for (const click of pointer.clicks) {
    const t = Math.min(1, click.ageMs / rippleMs),
      radius = (8 + 22 * t) * scale,
      thick = 3 * scale,
      alpha = 0.9 * (1 - t);
    const cx = Math.round(click.x),
      cy = Math.round(click.y),
      reach = Math.ceil(radius + thick + scale);
    for (let dy = -reach; dy <= reach; dy++)
      for (let dx = -reach; dx <= reach; dx++) {
        const d = Math.hypot(dx, dy);
        const off = Math.abs(d - radius);
        if (off <= thick / 2) put(cx + dx, cy + dy, 230, 244, 81, alpha);
        // Lime alone disappears on a white page.
        else if (off <= thick / 2 + scale)
          put(cx + dx, cy + dy, 16, 17, 12, alpha * 0.6);
      }
  }
  const px = Math.round(pointer.x),
    py = Math.round(pointer.y);
  const edge = 1.6,
    most = Math.ceil((19 + edge + 1) * scale);
  for (let dy = -Math.ceil(3 * scale); dy <= most; dy++)
    for (let dx = -Math.ceil(3 * scale); dx <= most; dx++) {
      const d = dartDistance(dx / scale, dy / scale) * scale;
      const cover = (at: number) => Math.max(0, Math.min(1, at - d + 0.5));
      const outline = cover(edge * scale);
      if (!outline) continue;
      put(px + dx, py + dy, 16, 17, 12, outline);
      put(px + dx, py + dy, 230, 244, 81, cover(0));
    }
}

export function summarize(chapters: Chapter[]) {
  return {
    steps: chapters.length,
    passed: chapters.filter((c) => c.status === "passed").length,
    failed: chapters.filter((c) => c.status === "failed").length,
  };
}
/** Each chapter ends where the next begins; the last ends with the video. */
export function close(chapters: Chapter[], durationSeconds: number) {
  const round = (n: number) => Math.round(n * 1000) / 1000;
  return chapters.map((chapter, i) => {
    const start = Math.min(chapter.startSeconds, durationSeconds);
    return {
      ...chapter,
      index: i + 1,
      startSeconds: round(start),
      endSeconds: round(
        Math.max(
          start,
          Math.min(
            chapters[i + 1]?.startSeconds ?? durationSeconds,
            durationSeconds,
          ),
        ),
      ),
    };
  });
}
/** Chapter markers that ordinary video players read from the file itself. */
export function chapterMetadata(walkthrough: Walkthrough) {
  const escape = (text: string) =>
    text.replace(/[=;#\\\n]/g, (c) => (c === "\n" ? " " : "\\" + c));
  const mark = { step: "", passed: "✓ ", failed: "✗ " };
  return [
    ";FFMETADATA1",
    `title=${escape(walkthrough.title)}`,
    ...walkthrough.chapters.flatMap((chapter) => [
      "[CHAPTER]",
      "TIMEBASE=1/1000",
      `START=${Math.round(chapter.startSeconds * 1000)}`,
      // Players drop zero-length chapters.
      `END=${Math.max(Math.round(chapter.endSeconds * 1000), Math.round(chapter.startSeconds * 1000) + 1)}`,
      `title=${escape(mark[chapter.status] + chapter.title)}`,
    ]),
    "",
  ].join("\n");
}
export const slug = (title: string) =>
  title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60) || "walkthrough";

/** One self-contained page: the video beside its chapters. Opens from disk. */
export function playerPage(walkthrough: Walkthrough, video: string) {
  const data = JSON.stringify(walkthrough).replace(/</g, "\\u003c");
  const text = (s: string) =>
    s.replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${text(walkthrough.title)}</title>
<style>
:root{color-scheme:light;--card:#fafaf9;--text:#1b1c18;--dim:#76786f;--line:#0000000f;--track:#d9d9d6;--good:#2c8a3d;--bad:#cf3a2b;--mono:ui-monospace,"SF Mono",Menlo,Consolas,monospace}
*{box-sizing:border-box}
body{margin:0;min-height:100vh;display:grid;place-items:center;padding:24px;background:#d3d3d1;color:var(--text);font:14px/1.4 Inter,ui-sans-serif,system-ui,-apple-system,"Segoe UI",sans-serif;-webkit-font-smoothing:antialiased}
main{width:min(100%,1320px,calc((100vh - 150px)*${walkthrough.width / walkthrough.height} + 280px));display:grid;grid-template-columns:minmax(0,1fr) 264px;background:var(--card);border-radius:16px;box-shadow:0 0 0 1px #00000008,0 24px 60px -12px #00000038}
.stage{min-width:0;padding:0 8px 6px;border-right:1px solid var(--line)}
header{display:flex;align-items:center;gap:10px;height:48px;padding:0 8px}
h1{flex:1;margin:0;font-size:14px;font-weight:500;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
svg{display:block;width:16px;height:16px;flex:none;fill:none;stroke:currentColor;stroke-width:1.6;stroke-linecap:round;stroke-linejoin:round}
.solid{fill:currentColor;stroke:none}
video{display:block;width:100%;aspect-ratio:${walkthrough.width}/${walkthrough.height};border-radius:8px;box-shadow:0 0 0 1px var(--line);cursor:pointer}
.bar{display:flex;align-items:center;gap:12px;height:44px;padding:0 4px}
button,header a{all:unset;cursor:pointer;width:32px;height:32px;display:grid;place-items:center;border-radius:8px;color:var(--text)}
button:hover,header a:hover{background:#0000000d}
time,.time,.mark{font:12px var(--mono);font-variant-numeric:tabular-nums;color:var(--dim)}
.time:first-of-type{color:var(--text)}
.track{flex:1;display:flex;gap:2px;height:24px;align-items:center;cursor:pointer;touch-action:none}
.seg{height:5px;min-width:3px;background:var(--track);overflow:hidden}
.seg i{display:block;height:100%;width:0;background:var(--text)}.seg.failed i{background:var(--bad)}
aside{min-width:0;display:flex;flex-direction:column}
aside header{padding:0 8px 0 16px}aside h2{margin:0;font-size:13px;font-weight:400;color:var(--dim)}aside h2 b{font:12px var(--mono);margin-left:6px}aside header a{margin-left:auto;color:var(--dim)}
ol{list-style:none;margin:0;padding:1px 8px;overflow:auto;flex:1 1 0;min-height:0;scrollbar-width:none}
li{display:grid;grid-template-columns:18px 1fr auto;gap:12px;align-items:center;min-height:52px;padding:8px 10px;border-radius:10px;cursor:pointer;text-wrap:pretty}
li:hover{background:#0000000a}li.on{background:#fff;box-shadow:0 0 0 1px var(--line),0 1px 3px #0000000a}
.mark{display:grid;place-items:center}
.passed .mark,.ok{color:var(--good)}.failed .mark,.no{color:var(--bad)}li.step.on .mark{color:var(--text)}
.note{display:none;margin-top:2px;font-size:12px;color:var(--dim)}.on .note,.failed .note{display:block}
footer{display:flex;align-items:center;gap:14px;min-height:50px;padding:8px 18px;flex-wrap:wrap;font-size:13px;color:var(--dim)}footer span{display:flex;align-items:center;gap:8px}
:focus-visible{outline:2px solid var(--text);outline-offset:-2px}
@media(max-width:860px){body{padding:12px;place-items:start stretch}main{width:100%;grid-template-columns:minmax(0,1fr)}.stage{border:0}ol{flex:none}}
</style></head><body><main>
<div class="stage"><header><svg viewBox="0 0 16 16"><rect x="1.5" y="2.5" width="13" height="9" rx="1.5"/><path d="M5.5 14h5"/></svg><h1 title="${text(walkthrough.title)}">${text(walkthrough.title)}</h1></header>
<video src="${text(video)}" preload="auto" playsinline></video>
<div class="bar"><button id="play"><svg class="solid" viewBox="0 0 16 16"><path/></svg></button><span class="time" id="now"></span><div class="track" id="track"></div><span class="time" id="end"></span><button id="full" aria-label="Full screen"><svg viewBox="0 0 16 16"><path d="M9.5 2.5h4v4M13.5 2.5l-4.5 4.5M6.5 13.5h-4v-4M2.5 13.5l4.5-4.5"/></svg></button></div></div>
<aside><header><h2>Chapters<b>${walkthrough.chapters.length}</b></h2><a href="${text(video)}" download aria-label="Download video" title="Download video"><svg viewBox="0 0 16 16"><path d="M8 2.5v8M4.5 7.5L8 11l3.5-3.5M3 13.5h10"/></svg></a></header><ol id="list"></ol><footer id="summary" title="Checks are judged by the agent"></footer></aside>
</main><script>
const data=${data},$=id=>document.getElementById(id),video=document.querySelector("video"),play=$("play"),track=$("track"),total=data.durationSeconds||1;
const clock=s=>Math.floor(s/60)+":"+String(Math.floor(s%60)).padStart(2,"0");
const icon=(d,solid)=>'<svg viewBox="0 0 16 16"'+(solid?' class="solid"':"")+'><path d="'+d+'"/></svg>',playing="M4 2.5v11l9.5-5.5z",tick="M3 8.5l3.200 3.200L13 4.5",cross="M4 4l8 8m0-8l-8 8";
const mark=(c,on)=>c.status==="passed"?icon(tick):c.status==="failed"?icon(cross):on?icon(playing,true):String(c.index).padStart(2,"0");
const {passed,failed}=data.summary;
$("summary").innerHTML=(passed?'<span><i class="ok">'+icon(tick)+"</i>"+passed+" passed</span>":"")+(failed?'<span><i class="no">'+icon(cross)+"</i>"+failed+" failed</span>":"");
if(data.error){const e=document.createElement("span");e.className="no";e.textContent=data.error;$("summary").append(e)}
const rows=data.chapters.map(c=>{
const li=document.createElement("li");li.tabIndex=0;li.className=c.status;const sign=document.createElement("span");sign.className="mark";sign.innerHTML=mark(c);if(c.status!=="step"){sign.role="img";sign.ariaLabel=c.status}
const body=document.createElement("span"),at=document.createElement("time");body.textContent=c.title;at.textContent=clock(c.startSeconds);
if(c.note){const n=document.createElement("span");n.className="note";n.textContent=c.note;body.append(n)}
li.append(sign,body,at);const go=()=>{video.currentTime=c.startSeconds+.001;video.play()};li.onclick=go;li.onkeydown=e=>{if(e.key==="Enter"){e.preventDefault();go()}};$("list").append(li);
const seg=document.createElement("div"),fill=document.createElement("i");seg.className="seg "+c.status;seg.title=c.title;seg.style.flex=Math.max(c.endSeconds-c.startSeconds,total/200)+" 0 0";seg.append(fill);track.append(seg);return{c,li,sign,seg,fill}});
// Segments have a minimum width, so a position is found within its own segment.
const seek=e=>{for(const r of rows){const b=r.seg.getBoundingClientRect();if(e.clientX<=b.right||r===rows[rows.length-1]){video.currentTime=r.c.startSeconds+Math.max(0,Math.min(1,(e.clientX-b.left)/b.width))*(r.c.endSeconds-r.c.startSeconds)+.001;return}}};
track.onpointerdown=e=>{track.setPointerCapture(e.pointerId);seek(e)};track.onpointermove=e=>{if(track.hasPointerCapture(e.pointerId))seek(e)};
const toggle=()=>video.paused?video.play():video.pause();play.onclick=video.onclick=toggle;$("full").onclick=()=>video.requestFullscreen();$("end").textContent=clock(total);
document.onkeydown=e=>{if(e.metaKey||e.ctrlKey||e.altKey)return;if(e.key===" "&&e.target.tagName!=="BUTTON"){e.preventDefault();toggle()}else if(e.key==="ArrowRight"||e.key==="ArrowLeft"){e.preventDefault();video.currentTime+=e.key==="ArrowRight"?2:-2}};
const face=()=>{play.querySelector("path").setAttribute("d",video.paused?playing:"M3.5 2.5h3v11h-3zm6 0h3v11h-3z");play.ariaLabel=video.paused?"Play":"Pause"};video.onplay=video.onpause=face;face();
let current;(function tick(){const t=video.currentTime;$("now").textContent=clock(t);let now;
for(const r of rows){const span=r.c.endSeconds-r.c.startSeconds;r.fill.style.width=(span<=0?(t>=r.c.startSeconds?100:0):Math.max(0,Math.min(1,(t-r.c.startSeconds)/span))*100)+"%";if(t>=r.c.startSeconds)now=r}
now??=rows[0];if(now&&now!==current){if(current){current.li.classList.remove("on");current.sign.innerHTML=mark(current.c)}now.li.classList.add("on");now.sign.innerHTML=mark(now.c,true);if(current)now.li.scrollIntoView({block:"nearest"});current=now}requestAnimationFrame(tick)})();
</script></body></html>
`;
}
