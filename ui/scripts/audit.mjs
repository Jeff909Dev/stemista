/**
 * Runs inside the page (page.evaluate): measures design rules on the rendered DOM, never on class
 * names (the family's audit, adapted). The amber budget counts visible amber nodes by
 * computed style; text keeps its contrast against what is painted under it; nothing spills out of
 * the window, the header or the footer; a text cut without an ellipsis is a fault, one cut with an
 * ellipsis is listed (a long title may be); no scroller asks for the platform's scrollbar; and a
 * disabled control never relies on opacity.
 */
export function auditPage() {
  const parseColors = (css) => {
    const out = [];
    for (const m of css.matchAll(/rgba?\(([^)]+)\)/g)) {
      const parts = m[1].split(/[\s,/]+/).filter(Boolean).map(Number);
      out.push({ r: parts[0], g: parts[1], b: parts[2], a: parts.length > 3 ? parts[3] : 1 });
    }
    // What color-mix() computes to: "color(srgb 0.07 0.13 0.14)", channels from 0 to 1.
    for (const m of css.matchAll(/color\(srgb ([^)]+)\)/g)) {
      const parts = m[1].split(/[\s/]+/).filter(Boolean).map(Number);
      out.push({ r: parts[0] * 255, g: parts[1] * 255, b: parts[2] * 255, a: parts.length > 3 ? parts[3] : 1 });
    }
    return out;
  };
  const hsl = ({ r, g, b }) => {
    const [rn, gn, bn] = [r / 255, g / 255, b / 255];
    const max = Math.max(rn, gn, bn);
    const min = Math.min(rn, gn, bn);
    const l = (max + min) / 2;
    const d = max - min;
    if (d === 0) return { h: 0, s: 0, l };
    const s = d / (1 - Math.abs(2 * l - 1));
    let h = max === rn ? ((gn - bn) / d) % 6 : max === gn ? (bn - rn) / d + 2 : (rn - gn) / d + 4;
    h = (h * 60 + 360) % 360;
    return { h, s, l };
  };
  // Amber family: #F59E0B is hue 38; its gradient stops sit at 32-40.
  const isAmber = (css) =>
    parseColors(css).some((c) => {
      if (c.a <= 0.05) return false;
      const { h, s, l } = hsl(c);
      return h >= 28 && h <= 52 && s >= 0.5 && l >= 0.3 && l <= 0.8;
    });

  const visible = (el) => {
    const r = el.getBoundingClientRect();
    // A straight line (a marker, a playhead) is a shape with no width or no height, never both.
    if (el instanceof SVGGeometryElement ? r.width === 0 && r.height === 0 : r.width === 0 || r.height === 0) return false;
    if (r.bottom <= 0 || r.right <= 0 || r.top >= innerHeight || r.left >= innerWidth) return false;
    const cs = getComputedStyle(el);
    return cs.visibility !== "hidden" && cs.display !== "none" && Number(cs.opacity) > 0;
  };
  // Covered by an overlay (a menu, a picker, the send message)? Then it is not what the eye sees.
  const overlays = [...document.querySelectorAll("[role=dialog], [role=listbox], [role=status][aria-live] > *")].filter(visible);
  const onTop = (el) => {
    const r = el.getBoundingClientRect();
    const x = r.left + r.width / 2;
    const y = r.top + r.height / 2;
    return !overlays.some((o) => {
      if (o.contains(el)) return false;
      const b = o.getBoundingClientRect();
      return x >= b.left && x <= b.right && y >= b.top && y <= b.bottom;
    });
  };
  const ownText = (el) => [...el.childNodes].some((n) => n.nodeType === 3 && n.textContent.trim());
  const describe = (el) => {
    const label = el.getAttribute("aria-label") || "";
    const text = (el.textContent || "").trim().slice(0, 28);
    return `${el.tagName.toLowerCase()}${label ? `[${label.slice(0, 40)}]` : ""}${text ? ` "${text}"` : ""}`;
  };

  // --- amber budget -------------------------------------------------------------------------------
  const amber = new Map();
  for (const el of document.querySelectorAll("body *")) {
    if (!visible(el) || !onTop(el)) continue;
    const cs = getComputedStyle(el);
    const hits = [];
    if (isAmber(cs.backgroundColor)) hits.push("background");
    if (cs.backgroundImage !== "none" && isAmber(cs.backgroundImage)) hits.push("gradient");
    for (const side of ["Top", "Right", "Bottom", "Left"]) if (parseFloat(cs[`border${side}Width`]) > 0 && isAmber(cs[`border${side}Color`])) hits.push("border");
    if (ownText(el) && isAmber(cs.color)) hits.push("text");
    if (el instanceof SVGGeometryElement) {
      if (cs.fill !== "none" && isAmber(cs.fill)) hits.push("fill");
      if (cs.stroke !== "none" && isAmber(cs.stroke)) hits.push("stroke");
    }
    if (!hits.length) continue;
    const node = el instanceof SVGElement && el.ownerSVGElement ? el.ownerSVGElement : el;
    const prev = amber.get(node) ?? new Set();
    hits.forEach((h) => prev.add(h));
    amber.set(node, prev);
  }
  const amberNodes = [...amber].map(([el, hits]) => ({ node: describe(el), via: [...hits] }));

  // --- text contrast against the painted background -------------------------------------------------
  const lum = ({ r, g, b }) => {
    const f = (v) => {
      const c = v / 255;
      return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
    };
    return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
  };
  const over = (top, bottom) => ({ r: top.r * top.a + bottom.r * (1 - top.a), g: top.g * top.a + bottom.g * (1 - top.a), b: top.b * top.a + bottom.b * (1 - top.a), a: 1 });
  const backgroundOf = (el) => {
    const layers = [];
    for (let n = el; n; n = n.parentElement) {
      const cs = getComputedStyle(n);
      if (cs.backgroundImage !== "none") {
        const stops = parseColors(cs.backgroundImage);
        if (stops.length) {
          const avg = stops.reduce((a, c) => ({ r: a.r + c.r / stops.length, g: a.g + c.g / stops.length, b: a.b + c.b / stops.length, a: Math.max(a.a, c.a) }), { r: 0, g: 0, b: 0, a: 0 });
          layers.push(avg);
          if (avg.a >= 1) break;
        }
      }
      const [bg] = parseColors(cs.backgroundColor);
      if (bg && bg.a > 0) {
        layers.push(bg);
        if (bg.a >= 1) break;
      }
    }
    return layers.reduceRight((acc, layer) => over(layer, acc), { r: 14, g: 14, b: 16, a: 1 });
  };
  const texts = [];
  for (const el of document.querySelectorAll("body *")) {
    if (!ownText(el) || !visible(el) || !onTop(el) || el.classList.contains("sr-only")) continue;
    const cs = getComputedStyle(el);
    const [fg] = parseColors(cs.color);
    if (!fg) continue;
    const bg = backgroundOf(el);
    const color = over(fg, bg);
    const l1 = lum(color);
    const l2 = lum(bg);
    const ratio = (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
    texts.push({ node: describe(el), ratio: Math.round(ratio * 100) / 100, size: parseFloat(cs.fontSize) });
  }
  texts.sort((a, b) => a.ratio - b.ratio);

  // --- fit -----------------------------------------------------------------------------------------
  const clipped = [];
  const truncated = [];
  const root = document.documentElement;
  if (root.scrollWidth > innerWidth || root.scrollHeight > innerHeight) clipped.push(`page ${root.scrollWidth}x${root.scrollHeight}`);
  for (const region of document.querySelectorAll("header, footer, main, section, [role=dialog], [role=listbox]")) {
    if (!visible(region)) continue;
    const r = region.getBoundingClientRect();
    if (r.left < -0.5 || r.top < -0.5 || r.right > innerWidth + 0.5 || r.bottom > innerHeight + 0.5) clipped.push(`${describe(region)} outside the window`);
    const cs = getComputedStyle(region);
    const scrolls = /auto|scroll/.test(cs.overflowY);
    if (!scrolls && region.scrollWidth > region.clientWidth + 1) clipped.push(`${describe(region)} overflows sideways ${region.scrollWidth} in ${region.clientWidth}`);
  }
  for (const el of document.querySelectorAll("body *")) {
    if (!ownText(el) || !visible(el)) continue;
    const cs = getComputedStyle(el);
    if (el.classList.contains("sr-only")) continue;
    const cutX = el.scrollWidth > el.clientWidth + 1 && cs.overflowX !== "visible";
    // Lines past a clamp, or below a box that hides them.
    if (el.scrollHeight > el.clientHeight + 3 && cs.overflowY === "hidden" && cs.display !== "inline" && el.clientHeight > 0) clipped.push(`${describe(el)} lines cut (${el.scrollHeight} in ${el.clientHeight})`);
    if (!cutX) continue;
    if (cs.textOverflow === "ellipsis") truncated.push(`${describe(el)} ${el.scrollWidth} in ${el.clientWidth}`);
    else clipped.push(`${describe(el)} text cut`);
  }
  // A child that pokes out of a box that hides overflow (a label wider than its button).
  for (const el of document.querySelectorAll("button, [role=radio]")) {
    if (!visible(el)) continue;
    if (el.scrollWidth > el.clientWidth + 1) clipped.push(`${describe(el)} content wider than the control (${el.scrollWidth} in ${el.clientWidth})`);
  }

  // --- scrollbars ---------------------------------------------------------------------------------------
  const scrollbars = [];
  for (const el of document.querySelectorAll("body *")) {
    if (!visible(el)) continue;
    const cs = getComputedStyle(el);
    if (!/auto|scroll/.test(cs.overflowX) && !/auto|scroll/.test(cs.overflowY)) continue;
    if (cs.scrollbarWidth !== "thin" && cs.scrollbarWidth !== "none") scrollbars.push(`${describe(el)} scrollbar-width ${cs.scrollbarWidth}`);
  }

  // --- disabled controls are a colour, never opacity --------------------------------------------------
  const dimmed = [...document.querySelectorAll("button:disabled, [aria-disabled=true]")].filter((el) => visible(el) && Number(getComputedStyle(el).opacity) < 1).map(describe);

  // --- every control has a name -------------------------------------------------------------------------
  const unnamed = [...document.querySelectorAll("button, input, [role=slider], [role=radio]")]
    .filter((el) => visible(el) && !(el.getAttribute("aria-label") || el.textContent.trim() || (el.id && document.querySelector(`label[for="${el.id}"]`))))
    .map(describe);

  // --- the send message takes its own place: it covers no control -----------------------------------
  const notice = document.querySelector("[role=status][aria-live] > *");
  const covered = [];
  if (notice && visible(notice)) {
    const n = notice.getBoundingClientRect();
    for (const el of document.querySelectorAll("button, input, [role=radio], [role=slider]")) {
      if (notice.contains(el) || !visible(el)) continue;
      const r = el.getBoundingClientRect();
      if (r.left < n.right && r.right > n.left && r.top < n.bottom && r.bottom > n.top) covered.push(describe(el));
    }
  }

  return {
    covered,
    clipped,
    truncated,
    scrollbars,
    dimmed,
    unnamed,
    amberNodes,
    contrast: { min: texts[0]?.ratio ?? null, below3: texts.filter((t) => t.ratio < 3), below45: texts.filter((t) => t.ratio < 4.5).map((t) => `${t.node} ${t.ratio}`), total: texts.length },
    minFont: Math.min(...texts.map((t) => t.size)),
  };
}
