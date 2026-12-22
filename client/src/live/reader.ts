import { api } from "../api";
import { MODE, recognise, type OcrLine } from "../ocr/engine";
import { clean, resize, unrule, type Region } from "../ocr/image";
import type { Finding, Rect, Word } from "../ocr/locate";
import { headingFromOcrLines } from "../ocr/pdfText";
import type { InvoiceText } from "../ocr/read";
import { Follower, greyOf } from "./follow";
import { bendOf, dropAt, flatten, type Bend } from "./flat";
import { at, back, sizeAt, chain, type Plane } from "./plane";
import { check, fullest, link, settle, tableIn, worth, type Found, type Look, type Pass } from "./words";

/**
 * Reads an invoice while the camera hovers over it. The paper is followed from picture to
 * picture, and each part of it is read from the clearest view so far: the whole page first, then
 * the header, the order rows and the product codes closer up. Nothing leaves the phone but the text.
 *
 * Places on a page are in page widths, both ways: x runs from 0 to 1 and y from 0 to the page's shape.
 */

const NO_TEXT: Required<InvoiceText> = { full: "", header: "", items: "", codes: "", heading: "" };
const PASSES = [["whole", "full"], ["header", "header"], ["rows", "items"], ["codes", "codes"]] as const;
/** The passes a page gets, in this order when all are in view. */
const ORDER: Pass[] = ["whole", "header", "rows", "codes"];
const DOING: Record<Pass, string> = { whole: "Page found. Reading all of it", header: "Reading the header, closer up", rows: "Reading the order rows", codes: "Checking the product codes", close: "Double-checking the marked values" };
const ASK: Record<Pass, string> = { whole: "Show the whole page", header: "Now hover over the top of the invoice", rows: "Now hover over the order rows", codes: "Now hover over the product codes", close: "Hover over the marked value" };
/** Whole parts are slow to read again, and single values are quick. */
const EXTRA_READS = 2;
const CLOSE_UPS = 7;
/** Heights are in pixels, for one line of print with its margin above and below. `even` divides out shadows first. */
const CLOSE_WAYS = [
  { margin: 0.75, height: 90, even: true },
  { margin: 0.75, height: 72, even: false },
  { margin: 1, height: 96, even: true },
];
/** Values looked at in one go. */
const AT_ONCE = 6;
/** The size of the picture used for following, along its long side. */
const SMALL = 480;
/** Following takes at most this share of the time, so a slow phone still reads and draws. */
const FOLLOW_SHARE = 0.4;

export interface Page {
  number: number;
  /** Height over width. */
  shape: number;
  looks: Look[];
  text: Required<InvoiceText>;
  /** The page itself, for its document and for the pieces lifted off it. Let go once the next page starts. */
  still: HTMLCanvasElement;
  saved: Promise<Picture> | null;
  /** Where the print is, in page widths. */
  print: Region;
  /** How folds and creases bend its lines. */
  bend: Bend | null;
  table: { top: number; bottom: number };
  /** False while its place is only a guess. */
  hasTable: boolean;
  findings: Finding[];
  /** Places to look at once more, close up. */
  doubts: Region[];
}

export interface LiveState {
  hint: string;
  /** wait: working. fix: the person can help. done: everything is read. */
  tone: "wait" | "fix" | "done";
  /** The part being read now, in page widths. */
  reading: Region | null;
  /** The part to hover over next, when it is out of view. */
  wanted: Region | null;
  found: Found | null;
  sure: ReadonlySet<string>;
  missing: ReadonlySet<string>;
  /** Pages finished before this one. */
  pagesBefore: number;
  page: Page | null;
  /** Every pass over the current page is in, so it can be used without reading the still again. */
  complete: boolean;
}

interface Shot {
  id: number;
  picture: HTMLCanvasElement;
  /** From the followed picture to this one, in small pixels. */
  plane: Plane;
  small: { width: number; height: number };
}

const quote = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
export interface Picture {
  data: Blob;
  width: number;
  height: number;
}

export function jpegOf(canvas: HTMLCanvasElement): Promise<Picture> {
  const { width, height } = canvas;
  return new Promise((done, fail) => canvas.toBlob((data) => (data ? done({ data, width, height }) : fail(new Error("The picture couldn't be saved. Take a photo instead."))), "image/jpeg", 0.9));
}

const sleep = (ms: number) => new Promise<void>((done) => setTimeout(done, ms));

export class LiveReader {
  state: LiveState = { hint: "Starting the camera", tone: "wait", reading: null, wanted: null, found: null, sure: new Set(), missing: new Set(), pagesBefore: 0, page: null, complete: false };
  /** From page widths to the video picture (0 to 1 across, and the same unit down), or null while the paper isn't found. */
  view: Plane | null = null;
  /** The last two places of the paper, to draw it where it will be by the time the screen shows it. */
  private track: { plane: Plane; time: number }[] = [];
  private cost = 25;

  private pages: Page[] = [];
  private listeners = new Set<() => void>();
  private closed = false;
  private follower: Follower | null = null;
  private followed: Plane = [1, 0, 0, 0, 1, 0, 0, 0, 1];
  /** From page widths to the picture the follower started from. */
  private anchor: Plane | null = null;
  private lens = document.createElement("canvas");
  private patch = document.createElement("canvas");
  private lastTick = 0;
  private lastSeen = 0;
  private heldAt = 0;
  private steadySince = 0;
  private sharpest = 0;
  private waiting: { since: number; take: (shot: Shot) => void } | null = null;
  private extra = { whole: 0, header: 0, rows: 0, codes: 0, close: 0 };
  /** Pictures of each part that came out unreadable. After three, the scan goes on without it. */
  private blurred = { whole: 0, header: 0, rows: 0, codes: 0, close: 0 };
  private strayed = 0;
  private shots = 0;
  private partial = 0;

  constructor(private video: HTMLVideoElement) {
    this.patch.width = this.patch.height = 200;
  }

  subscribe = (listener: () => void) => (this.listeners.add(listener), () => void this.listeners.delete(listener));
  snapshot = () => this.state;
  private set(change: Partial<LiveState>) {
    if (this.closed) return;
    this.state = { ...this.state, ...change };
    this.listeners.forEach((l) => l());
  }

  start(): void {
    const beat = (now: number) => {
      if (this.closed) return;
      if (now - this.lastTick >= Math.max(30, this.cost / FOLLOW_SHARE) && this.video.readyState >= 2 && !document.hidden) {
        this.lastTick = now;
        const from = performance.now();
        this.follow();
        const took = performance.now() - from;
        this.cost += (took - this.cost) * 0.15;
      }
      requestAnimationFrame(beat);
    };
    requestAnimationFrame(beat);
    // The text reader takes a moment to load, so that starts while the camera is being pointed.
    const blank = document.createElement("canvas");
    blank.width = blank.height = 64;
    void recognise(blank, MODE.block).catch(() => undefined);
    void this.read();
  }

  close(): void {
    this.closed = true;
    this.listeners.clear();
  }

  /** Where the paper is at this moment, carried on from its last two places. The picture moves on while they are worked out. */
  viewAt(time: number): Plane | null {
    const [a, b] = this.track;
    if (!a || !b) return this.view;
    const gap = b.time - a.time;
    const share = Math.min(1, (time - b.time) / gap);
    if (gap > 250 || share <= 0) return b.plane;
    const step = chain(b.plane, back(a.plane));
    return chain(step.map((v, i) => (i % 4 === 0 ? 1 : 0) + (v - (i % 4 === 0 ? 1 : 0)) * share), b.plane);
  }

  /* ------------------------------------------------------------- pictures */

  /** Looks at the current picture: where the paper went, and whether it is good enough to read from. */
  private follow(): void {
    const { videoWidth: w, videoHeight: h } = this.video;
    const scale = SMALL / Math.max(w, h);
    const [sw, sh] = [Math.round(w * scale), Math.round(h * scale)];
    if (this.lens.width !== sw || this.lens.height !== sh) {
      // Also when the phone is turned: the picture changes shape, so the paper is looked for again.
      [this.lens.width, this.lens.height] = [sw, sh];
      this.follower = null;
      this.anchor = this.view = null;
    }
    const pen = this.lens.getContext("2d", { willReadFrequently: true })!;
    pen.drawImage(this.video, 0, 0, sw, sh);
    const grey = greyOf(pen.getImageData(0, 0, sw, sh).data, sw, sh);
    let steady = false;
    if (!this.follower) {
      this.follower = new Follower(grey);
      this.followed = [1, 0, 0, 0, 1, 0, 0, 0, 1];
    } else {
      const step = this.follower.add(grey);
      if (step.held) (this.followed = step.plane), (this.heldAt = performance.now());
      // Measured per tenth of a second, however often pictures come in.
      steady = step.held && (step.moved * 100) / Math.max(40, performance.now() - this.lastSeen) < 0.02;
      // Before a page is found, whatever is in view is a fresh start. After, the paper gets time to come back.
      if (!step.held && performance.now() - this.heldAt > (this.anchor ? 2500 : 350)) {
        this.follower = new Follower(grey);
        this.followed = [1, 0, 0, 0, 1, 0, 0, 0, 1];
        this.anchor = null;
      }
      this.view = this.anchor && step.held ? chain([1 / sw, 0, 0, 0, 1 / sw, 0, 0, 0, 1], chain(this.followed, this.anchor)) : this.anchor ? this.view : null;
    }
    this.lastSeen = performance.now();
    this.track = this.view ? [...this.track.slice(-1), { plane: this.view, time: performance.now() }] : [];
    if (!this.waiting) return;
    const waited = performance.now() - this.waiting.since;
    const sharp = this.sharpness(w, h);
    this.sharpest = Math.max(sharp, this.sharpest * 0.985);
    // Fussy at first, then content with less: a slightly soft picture beats none.
    this.steadySince = steady ? this.steadySince || performance.now() : 0;
    // The first picture sets the page up, so it waits until the hand has settled.
    if (!this.state.page && (!steady || performance.now() - this.steadySince < 450) && waited < 4000) return;
    const good = steady && sharp > this.sharpest * (waited < 1500 ? 0.8 : 0.6);
    if (!good && !(waited > 4000 && steady)) {
      if (waited > 1800) this.set({ hint: "Hold a little steadier", tone: "fix" });
      return;
    }
    const { take } = this.waiting;
    this.waiting = null;
    const picture = document.createElement("canvas");
    const size = Math.min(1, 3840 / Math.max(w, h));
    [picture.width, picture.height] = [Math.round(w * size), Math.round(h * size)];
    picture.getContext("2d", { willReadFrequently: true })!.drawImage(this.video, 0, 0, picture.width, picture.height);
    take({ id: ++this.shots, picture, plane: this.followed, small: { width: sw, height: sh } });
  }

  /** The strongest edges in three patches down the middle, at full size: blur softens those first. */
  private sharpness(w: number, h: number): number {
    const n = this.patch.width;
    const pen = this.patch.getContext("2d", { willReadFrequently: true })!;
    let best = 0;
    for (const [x, y] of [[0.3, 0.3], [0.5, 0.5], [0.35, 0.7]] as const) {
      pen.drawImage(this.video, w * x - n / 2, h * y - n / 2, n, n, 0, 0, n, n);
      const px = pen.getImageData(0, 0, n, n).data;
      const edges: number[] = [];
      for (let r = 1; r < n - 1; r += 2) {
        for (let c = 1; c < n - 1; c += 2) {
          const i = (r * n + c) * 4 + 1;
          edges.push(Math.abs(px[i - 4]! + px[i + 4]! + px[i - n * 4]! + px[i + n * 4]! - 4 * px[i]!));
        }
      }
      edges.sort((a, b) => b - a);
      best = Math.max(best, edges[Math.floor(edges.length * 0.03)]!);
    }
    return best;
  }

  private shot(): Promise<Shot> {
    return new Promise((take) => (this.waiting = { since: performance.now(), take }));
  }

  /* -------------------------------------------------------------- reading */

  private async read(): Promise<void> {
    this.set({ hint: "Point the camera at the invoice", tone: "wait" });
    while (!this.closed) {
      try {
        const { page } = this.state;
        if (!page) await this.readWhole();
        else if (!this.anchor) await this.findAgain(page);
        else if (this.state.tone === "done") await sleep(150);
        else await this.readPart(page);
      } catch (error) {
        console.error("Live reading failed", error);
        this.set({ reading: null, hint: "That picture couldn't be read. Trying again", tone: "fix" });
        await sleep(600);
      }
    }
  }

  private async readWhole(): Promise<void> {
    const shot = await this.shot();
    if (this.closed) return;
    const { width, height } = shot.picture;
    const shape = height / width;
    // Until the text is in, the page is the picture itself.
    const toShot: Plane = [shot.small.width, 0, 0, 0, shot.small.width, 0, 0, 0, 1];
    this.anchor = chain(back(shot.plane), toShot);
    this.set({ hint: "Reading the page. You can keep moving", tone: "wait", reading: { left: 0, top: 0, right: 1, bottom: shape } });
    // A quick look, to find the page and how it lies. It is read properly after that, laid flat.
    const looked = scaled(shot.picture, 2200);
    const read = await recognise(clean(looked), MODE.auto);
    if (this.closed) return;
    const words = read.lines.flatMap((l) => l.words).filter((w) => /[A-Za-z0-9]{3}/.test(w.text) && w.confidence > 35);
    const heights = words.map((w) => (w.bottom - w.top) * height).sort((a, b) => a - b);
    if (words.length < 25 || heights[heights.length >> 1]! < 11) {
      this.anchor = this.view = null;
      const why = words.length < 25 ? "No invoice text in view yet. Fill the screen with the page" : Math.min(width, height) < 1400
            ? "This camera's live picture isn't sharp enough. Close this and use Take photo"
            : "Too far away. Move closer until the page fills the screen";
      return this.set({ reading: null, hint: why, tone: "fix" });
    }

    // Print running off the bottom of the picture, and no table yet: only the top of the page is in view.
    const cutOff = words.some((w) => w.bottom > 0.985);
    if (cutOff && !read.lines.some((l) => /qty|quantity|hsn|amount/i.test(l.text)) && ++this.partial < 3) {
      this.anchor = this.view = null;
      return this.set({ reading: null, hint: "Show the whole page, from top to bottom", tone: "fix" });
    }
    this.partial = 0;

    // The page is kept upright: a tilt in this first picture is taken out of everything after it.
    const tilt = tiltOf(read.lines, shape);
    const [cos, sin] = [Math.cos(tilt), Math.sin(tilt)];
    const toPicture: Plane = [cos, -sin, 0.5 - cos * 0.5 + sin * (shape / 2), sin, cos, shape / 2 - sin * 0.5 - cos * (shape / 2), 0, 0, 1];
    const fromPicture = back(toPicture);
    if (this.anchor) this.anchor = chain(this.anchor, toPicture);
    const number = this.pages.length + 1;
    const place = (x: number, y: number): [number, number] => at(fromPicture, x, y * shape);
    const placed = placeWords(read.lines, number, shape, (l, t, r, b) => {
      const [cx, cy] = place((l + r) / 2, (t + b) / 2);
      return { x: cx - (r - l) / 2, y: cy - ((b - t) * shape) / 2, w: r - l, h: (b - t) * shape };
    });
    if (this.pages.some((p) => sameSheet(placed, p.looks[0]!.words))) {
      this.anchor = this.view = null;
      this.set({ reading: null, hint: `That page is already read. Show page ${number}`, tone: "fix" });
      return sleep(700);
    }
    const print = printOf(placed, shape);
    const page: Page = {
      number,
      shape,
      looks: [{ pass: "whole", shot: shot.id, lines: read.lines.map((l) => l.text), words: placed }],
      text: { ...NO_TEXT, heading: headingFromOcrLines(read.lines) },
      still: flatten(shot.picture, chain([width, 0, 0, 0, width, 0, 0, 0, 1], toPicture), { left: 0, top: 0, right: 1, bottom: shape }, Math.min(width, 1900), null, shape),
      saved: null,
      print,
      bend: bendOf(placed, shape),
      // Where it usually is, until its headings are read.
      table: { top: print.top + (print.bottom - print.top) * 0.4, bottom: print.bottom },
      hasTable: false,
      findings: [],
      doubts: [],
    };
    shot.picture.width = 0;
    this.extra = { whole: 0, header: 0, rows: 0, codes: 0, close: 0 };
    this.blurred = { whole: 0, header: 0, rows: 0, codes: 0, close: 0 };
    this.findTable(page);
    this.set({ page, reading: null });
    await this.judge(page);
  }

  private findTable(page: Page): void {
    const level = (w: Word) => (w.y + w.h / 2) * page.shape - dropAt(page.bend, w.x + w.w / 2, w.y * page.shape, page.shape);
    const table = tableIn(page.looks, page.number, level, page.print);
    if (table) [page.table, page.hasTable] = [table, true];
  }

  /** After the paper was lost, its place is found again by the words on it. */
  private async findAgain(page: Page): Promise<void> {
    const shot = await this.shot();
    if (this.closed || this.anchor) return;
    this.set({ hint: "Finding the place again", tone: "wait" });
    const read = await recognise(clean(scaled(shot.picture, 1800)), MODE.auto);
    if (this.closed) return;
    const shape = shot.picture.height / shot.picture.width;
    shot.picture.width = 0;
    const seen = placeWords(read.lines, page.number, 1, (l, t, r, b) => ({ x: l, y: t, w: r - l, h: b - t }));
    const place = link(seen, page.looks.flatMap((l) => l.words), shape, page.shape, 0.012);
    if (!place) {
      // Whatever is in view now matches nothing: after a few tries, it is read as a fresh start.
      if (++this.strayed >= 3 && seen.flat().filter((w) => (w.confidence ?? 0) > 60).length > 40) {
        this.strayed = 0;
        return this.set({ page: null, found: null, sure: new Set(), missing: new Set(), complete: false });
      }
      return this.set({ hint: "Go back to the invoice, with the whole page in view", tone: "fix" });
    }
    this.strayed = 0;
    this.anchor = chain(back(shot.plane), chain([shot.small.width, 0, 0, 0, shot.small.width, 0, 0, 0, 1], back(place.plane)));
  }

  /** The part each pass reads, in page widths. */
  private part(page: Page, pass: Pass): Region {
    const { left, right, top } = page.print;
    if (pass === "whole") return { left: Math.max(0, left - 0.02), right: Math.min(1, right + 0.02), top: Math.max(0, top - 0.03), bottom: Math.min(page.shape, page.print.bottom + 0.03) };
    if (pass === "close") return page.doubts.find((d) => this.sees(d)) ?? page.doubts[0]!;
    if (pass === "header") return { left, right, top, bottom: page.table.top + 0.03 };
    return { left, right: pass === "codes" ? left + (right - left) * 0.65 : right, top: Math.max(0, page.table.top), bottom: Math.min(page.shape, page.table.bottom + 0.015) };
  }

  /** What is still worth reading, the most useful first. */
  private next(page: Page): Pass[] {
    const { sure } = this.state;
    const base = ORDER.filter((p) => this.needs(page, p, this.state.found) && !this.hasRead(page, p));
    if (base.length > 0) return base;
    if (page.doubts.length > 0 && this.extra.close < CLOSE_UPS) return ["close"];
    const again: Pass[] = page.hasTable || this.extra.whole > 0 ? [] : ["whole"];
    if (page.number === 1 && (["supplier", "number", "date"] as const).some((k) => !sure.has(k))) again.push("header");
    if (!sure.has("lines")) again.push(...(this.extra.rows > this.extra.codes ? (["codes", "rows"] as const) : (["rows", "codes"] as const)));
    return again.filter((p) => this.extra[p] < EXTRA_READS);
  }

  private async readPart(page: Page): Promise<void> {
    const passes = this.next(page);
    if (passes.length === 0) return this.finishPage();
    const inView = passes.filter((p) => this.sees(this.part(page, p)));
    if (inView.length === 0) {
      const wanted = this.part(page, passes[0]!);
      if (this.view) this.set({ hint: ASK[passes[0]!], tone: "fix", wanted });
      return sleep(120);
    }
    const pass = inView[0]!;
    this.set({ wanted: null });
    const shot = await this.shot();
    if (this.closed || !this.anchor || this.state.page !== page) return;
    if (pass === "close") return this.readClose(page, shot);
    const area = this.part(page, pass);
    const toShot = chain([shot.picture.width / shot.small.width, 0, 0, 0, shot.picture.width / shot.small.width, 0, 0, 0, 1], chain(shot.plane, this.anchor));
    if (!within(toShot, area, shot.picture.width, shot.picture.height)) return;
    const again = this.hasRead(page, pass);
    if (again) this.extra[pass]++;
    this.set({ reading: area, tone: "wait", hint: again ? "Checking the values once more" : DOING[pass] });

    const near = sizeAt(toShot, (area.left + area.right) / 2, (area.top + area.bottom) / 2);
    const long = Math.max(area.right - area.left, area.bottom - area.top);
    const view = flatten(shot.picture, toShot, area, Math.min(near * 3 * (area.right - area.left), ((pass === "header" ? 2300 : 2700) / long) * (area.right - area.left)), page.bend, page.shape);
    shot.picture.width = 0;
    const plain = clean(view);
    const read =
      pass === "codes"
        ? await recognise(unrule(plain), MODE.sparse, "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-/. ")
        : await recognise(pass === "rows" ? unrule(plain) : plain, pass === "whole" ? MODE.auto : MODE.block);
    if (this.closed || this.state.page !== page) return;
    const [w, h] = [area.right - area.left, area.bottom - area.top];
    const words = placeWords(read.lines, page.number, page.shape, (l, t, r, b) => {
      const [x, y] = [area.left + l * w, area.top + t * h];
      const [wide, high] = [(r - l) * w, (b - t) * h];
      return { x, y: y + dropAt(page.bend, x + wide / 2, y + high / 2, page.shape), w: wide, h: high };
    });
    this.steer(page, words);
    if (pass !== "codes" && sureness(words) < 45) {
      this.blurred[pass]++;
      return this.set({ reading: null, hint: "That one came out blurred. Hold a little steadier", tone: "fix" });
    }
    page.looks.push({ pass, shot: shot.id, lines: read.lines.map((l) => l.text), words });
    // Every look adds to what is known of how the paper lies.
    if (pass !== "codes") page.bend = bendOf(page.looks.filter((l) => l.pass !== "codes").flatMap((l) => l.words), page.shape) ?? page.bend;
    if (pass === "whole") page.text.heading = headingFromOcrLines(read.lines);
    this.findTable(page);
    this.set({ reading: null });
    await this.judge(page);
  }

  /** Small pictures of the values still in doubt, each large enough to read well. */
  private async readClose(page: Page, shot: Shot): Promise<void> {
    this.extra.close++;
    const k = shot.picture.width / shot.small.width;
    const toShot = chain([k, 0, 0, 0, k, 0, 0, 0, 1], chain(shot.plane, this.anchor!));
    const seen = page.doubts.filter((d) => within(toShot, d, shot.picture.width, shot.picture.height));
    // Different ones each time, when there are more than fit in one go.
    const turn = ((this.extra.close - 1) * AT_ONCE) % Math.max(1, seen.length);
    // Small print reads differently at each size and margin, so each value is read a few ways.
    const line = printHeight(page) * 2.7;
    const ways = CLOSE_WAYS.map(() => [] as Word[][]);
    for (const doubt of [...seen.slice(turn), ...seen.slice(0, turn)].slice(0, AT_ONCE)) {
      this.set({ reading: doubt, tone: "wait", hint: DOING.close });
      for (const [i, way] of CLOSE_WAYS.entries()) {
        const [middle, tall] = [(doubt.top + doubt.bottom) / 2, (doubt.bottom - doubt.top) * way.margin];
        const area = { ...doubt, top: Math.max(0, middle - tall / 2), bottom: Math.min(page.shape, middle + tall / 2) };
        const [w, h] = [area.right - area.left, area.bottom - area.top];
        const near = sizeAt(toShot, area.left + w / 2, middle);
        const view = flatten(shot.picture, toShot, area, Math.min(near * 3, way.height / (line * way.margin), 2600 / w) * w, page.bend, page.shape);
        const read = await recognise(way.even ? clean(view) : view, MODE.block);
        if (this.closed || this.state.page !== page) return;
        ways[i]!.push(
          ...placeWords(read.lines, page.number, page.shape, (l, t, r, b) => {
            const [x, y] = [area.left + l * w, area.top + t * h];
            return { x, y: y + dropAt(page.bend, x + ((r - l) * w) / 2, y, page.shape), w: (r - l) * w, h: (b - t) * h };
          }),
        );
      }
    }
    shot.picture.width = 0;
    this.set({ reading: null });
    for (const words of ways) if (words.length > 0) page.looks.push({ pass: "close", shot: shot.id, lines: [], words });
    await this.judge(page);
  }

  /** Following drifts by a hair; words that are already placed say exactly where this view was. */
  private steer(page: Page, words: Word[][]): void {
    if (!this.anchor) return;
    const found = link(words, page.looks.filter((l) => l.pass === "whole").flatMap((l) => l.words), page.shape, page.shape, 0.01);
    if (!found) return;
    // Words from a strip of the page say where the strip is, but not how the rest of it tilts away.
    const ys = found.kept.map((p) => p[1]);
    const shift = (k: 0 | 1) => found.kept.reduce((t, p) => t + p[k + 2]! - p[k]!, 0) / found.kept.length;
    const off: Plane = Math.max(...ys) - Math.min(...ys) > page.shape * 0.5 ? found.plane : [1, 0, shift(0), 0, 1, shift(1), 0, 0, 1];
    for (const w of words.flat()) {
      const [x, y] = at(off, w.x + w.w / 2, (w.y + w.h / 2) * page.shape);
      w.x = x - w.w / 2;
      w.y = y / page.shape - w.h / 2;
    }
    this.anchor = chain(this.anchor, back(off));
  }

  private sees(area: Region): boolean {
    return this.view !== null && within(this.view, area, 1, this.lens.height / this.lens.width);
  }

  /* ------------------------------------------------------------- answers */

  /** The text of every page so far, laid out the way the server gets it from a photo or a PDF. */
  private together(current: Required<InvoiceText> | null): Required<InvoiceText> {
    const all = [...this.pages.map((p) => p.text), ...(current ? [current] : [])];
    if (all.length === 1) return all[0]!;
    const join = (k: "full" | "items" | "codes") => all.map((t) => `${t[k]}\n`).join("");
    return { full: join("full"), items: join("items"), codes: join("codes"), header: all[0]!.header, heading: all[0]!.heading };
  }

  private async ask(page: Page): Promise<Found | null> {
    try {
      const found = await api.invoices.tryReading.mutate({ text: this.together(page.text) });
      return this.closed || this.state.page !== page ? null : found;
    } catch (error) {
      console.error("Asking the server failed", error);
      this.set({ hint: "No connection. Still reading; the details appear when it's back", tone: "fix" });
      await sleep(1500);
      return null;
    }
  }

  /** Settles the text from every reading so far, asks the server what it says, and checks the answer against the paper. */
  private async judge(page: Page): Promise<void> {
    const texts = Object.fromEntries(PASSES.map(([pass, field]) => [field, ((base) => (base ? settle(base, page.looks) : ""))(fullest(page.looks, pass))]));
    const before = page.text;
    page.text = { ...page.text, ...texts };
    let found = await this.ask(page);
    if (!found) return;
    const last = this.state.found;
    if (last && worth(found) < worth(last)) {
      page.text = before;
      found = last;
    }
    let checked = check(found, this.looks(page));
    if (checked.fixes.length > 0) {
      const text = page.text;
      page.text = Object.fromEntries(Object.entries(text).map(([k, v]) => [k, checked.fixes.reduce((t, f) => t.replace(new RegExp(f.from.split(/\s+/).map(quote).join("\\s+"), "g"), () => f.to), v)])) as Required<InvoiceText>;
      const after = await this.ask(page);
      if (!after) return;
      if (worth(after) >= worth(found)) {
        found = after;
        checked = check(after, this.looks(page));
      } else page.text = text;
    }
    page.findings = checked.findings.filter((f) => f.page === page.number);
    page.doubts = checked.doubts.filter((d) => d.page === page.number).map(({ rect: r }) => {
      // A box can be too tall, where two lines were taken for one: the usual height of print decides.
      const tall = Math.min(r.h * page.shape, printHeight(page) * 1.35 * Math.max(1, Math.round((r.h * page.shape) / (printHeight(page) * 1.7))));
      const middle = (r.y + r.h / 2) * page.shape - dropAt(page.bend, r.x + r.w / 2, r.y * page.shape, page.shape);
      return { left: Math.max(0, r.x - tall * 0.5), right: Math.min(1, r.x + r.w + tall * 0.5), top: Math.max(0, middle - tall), bottom: Math.min(page.shape, middle + tall) };
    });
    this.set({ found, sure: checked.sure, missing: checked.missing, complete: this.isComplete(page, found) });
  }

  /** The first look at the page was only to find it, so the whole page counts once it is read again. */
  private hasRead(page: Page, pass: Pass): boolean {
    return page.looks.filter((l) => l.pass === pass).length > (pass === "whole" ? 1 : 0) || this.blurred[pass] >= 3;
  }

  /** Only the first page has a header, and the codes are read on their own only when the rows gave none. */
  private needs(page: Page, pass: Pass, found: Found | null): boolean {
    if (pass === "header") return page.number === 1;
    if (pass === "codes") return this.hasRead(page, "rows") && (!found || found.lines.length === 0 || found.lines.some((l) => !l.productCode));
    return true;
  }

  private isComplete(page: Page, found: Found): boolean {
    return ORDER.every((p) => !this.needs(page, p, found) || this.hasRead(page, p));
  }

  private looks(page: Page): Look[] {
    return [...this.pages, page].flatMap((p) => p.looks);
  }

  private finishPage(): void {
    const { missing } = this.state;
    const names = { supplier: "the supplier", number: "the invoice number", date: "the date", lines: "the order lines" };
    const gone = [...missing].map((k) => names[k as keyof typeof names]);
    const { found } = this.state;
    const added = found?.lines.reduce((t, l) => t + (l.orderedQty ?? 0), 0) ?? 0;
    const short = found?.total != null && found.lines.length > 0 && Math.abs(added - found.total) > 0.001;
    this.set({
      tone: "done",
      wanted: null,
      reading: null,
      hint:
        gone.length > 0
          ? `Couldn't find ${gone.join(" or ")}. You can type ${gone.length === 1 ? "it" : "them"} in next`
          : short
            ? `The invoice's total is ${found!.total} units, but the lines add up to ${added}. Check them next`
            : "Everything is read",
    });
  }

  /** Another go at what is missing or unsure, for when the person moves in closer. */
  tryAgain(): void {
    this.extra = { whole: 0, header: 0, rows: 0, codes: 0, close: 0 };
    this.set({ tone: "wait", hint: "Hover closer over the part that's missing" });
  }

  nextPage(): void {
    const { page } = this.state;
    if (!page) return;
    page.saved = jpegOf(page.still);
    void page.saved.then(() => (page.still.width = 0), () => undefined);
    this.pages.push(page);
    this.follower = null;
    this.anchor = this.view = null;
    this.set({ page: null, pagesBefore: this.pages.length, complete: false, tone: "wait", hint: `Point the camera at page ${this.pages.length + 1}` });
  }

  /** Everything needed to save the invoice, or a plain picture when nothing was read yet. */
  result(): { pages: Page[]; text: Required<InvoiceText> | null; photo: HTMLCanvasElement | null } {
    const { page, complete } = this.state;
    const pages = page ? [...this.pages, page] : this.pages;
    if (pages.length === 0) {
      const photo = document.createElement("canvas");
      [photo.width, photo.height] = [this.video.videoWidth, this.video.videoHeight];
      photo.getContext("2d")!.drawImage(this.video, 0, 0);
      return { pages, text: null, photo };
    }
    // Between pages there is no current one: the finished pages are the invoice.
    return { pages, text: page && !complete ? null : this.together(page ? page.text : null), photo: null };
  }
}

/* --------------------------------------------------------------- helpers */

/** OCR lines as words on the page. `spot` answers in page widths; words are kept as fractions of the page. */
function placeWords(lines: OcrLine[], page: number, shape: number, spot: (left: number, top: number, right: number, bottom: number) => Rect): Word[][] {
  return lines.map((l) =>
    l.words.flatMap((w) => {
      const r = spot(w.left, w.top, w.right, w.bottom);
      // A table's rule read as a letter joins two cells: "2|AB-100" is row 2 and a code.
      const letter = r.w / w.text.length;
      return [...w.text.matchAll(/[^|{}[\]]+/g)].map((m) => ({ text: m[0], page, confidence: w.confidence, x: r.x + m.index * letter, w: m[0].length * letter, y: r.y / shape, h: r.h / shape }));
    }),
  );
}

/** The part of the page with print on it, in page widths, with room around it. */
function printOf(lines: Word[][], shape: number): Region {
  const words = lines.flat().filter((w) => /[A-Za-z0-9]{3}/.test(w.text) && (w.confidence ?? 0) > 35);
  const share = (values: number[], s: number) => values.sort((a, b) => a - b)[Math.round((values.length - 1) * s)]!;
  return {
    left: Math.max(0, share(words.map((w) => w.x), 0.01) - 0.035),
    right: Math.min(1, share(words.map((w) => w.x + w.w), 0.99) + 0.035),
    top: Math.max(0, share(words.map((w) => w.y), 0.01) * shape - 0.03),
    bottom: Math.min(shape, share(words.map((w) => w.y + w.h), 0.99) * shape + 0.03),
  };
}

/** The usual height of a word, in page widths. */
function printHeight(page: Page): number {
  const heights = page.looks[0]!.words.flat().filter((w) => w.text.length >= 3).map((w) => w.h * page.shape).sort((a, b) => a - b);
  return heights[heights.length >> 1] ?? 0.012;
}

/** How surely a reading's words were read, 0 to 100. */
function sureness(lines: Word[][]): number {
  const words = lines.flat().filter((w) => /[A-Za-z0-9]{3}/.test(w.text));
  return words.reduce((t, w) => t + (w.confidence ?? 0), 0) / Math.max(1, words.length);
}

/** Whether two readings are of one sheet. Pages of one invoice share their header, but not their rows. */
function sameSheet(a: Word[][], b: Word[][]): boolean {
  const words = (lines: Word[][]) => new Set(lines.flat().map((w) => w.text.toUpperCase().replace(/[^A-Z0-9]/g, "")).filter((t) => t.length >= 4));
  const [one, two] = [words(a), words(b)];
  const shared = [...one].filter((t) => two.has(t)).length;
  return shared > Math.min(one.size, two.size) * 0.72;
}

/** How far the lines of text lean, in radians, from the long lines. */
function tiltOf(lines: OcrLine[], shape: number): number {
  const leans = lines
    .filter((l) => l.words.length >= 4)
    .map((l) => [l.words[0]!, l.words.at(-1)!] as const)
    .filter(([a, b]) => b.left - a.left > 0.25)
    .map(([a, b]) => Math.atan2((b.bottom - a.bottom) * shape, b.left - a.left))
    .sort((a, b) => a - b);
  const lean = leans.length >= 3 ? leans[leans.length >> 1]! : 0;
  return Math.abs(lean) < 0.006 || Math.abs(lean) > 0.4 ? 0 : lean;
}

function scaled(source: HTMLCanvasElement, long: number): HTMLCanvasElement {
  const k = Math.min(3, long / Math.max(source.width, source.height));
  const canvas = document.createElement("canvas");
  [canvas.width, canvas.height] = [Math.round(source.width * k), Math.round(source.height * k)];
  const pen = canvas.getContext("2d", { willReadFrequently: true })!;
  resize(pen, source, [0, 0, source.width, source.height], canvas.width, canvas.height);
  return canvas;
}

/** Whether a part of the page is fully inside a picture, give or take a hair. */
function within(toPicture: Plane, area: Region, width: number, height: number): boolean {
  const slack = 0.015;
  return [area.left, area.right].every((x) =>
    [area.top, area.bottom].every((y) => {
      const [px, py] = at(toPicture, x, y);
      return px > -slack * width && px < width * (1 + slack) && py > -slack * width && py < height + slack * width;
    }),
  );
}

