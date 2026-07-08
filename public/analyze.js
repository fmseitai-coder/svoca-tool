const API_URL = "https://svoca-analyzer.fmseitai.workers.dev";

const ROLE_LABELS = {
  S: "主語",
  V: "動詞",
  O: "目的語",
  O1: "間接目的語(〜に)",
  O2: "直接目的語(〜を)",
  C: "補語",
  A: "必須副詞句",
  CONN: "つなぎ言葉",
};

// 特殊構文リスト(※1〜※10)。id は Worker 側の判定タグと対応
const SPECIALS = [
  { id: "imperative", name: "命令文", desc: "「(You) Please be aware...」のように主語 you を言わない。文が動詞(または Please + 動詞)で始まったら命令文を疑う。" },
  { id: "subject_ellipsis", name: "主語の省略", desc: "He came in and (he) sat down. のように and / but / or でつながった2つ目の節の主語が省略される。前の節の主語を借りて読む。" },
  { id: "participle", name: "分詞構文", desc: "Walking down the street, I met her. 文頭の 〜ing / 〜ed のカタマリに主語はなく、主節の主語と同じ。" },
  { id: "formal_it", name: "形式主語の it", desc: "It is important to arrive early. の It は置き物で、本当の主語は to 以下(または that 節)。" },
  { id: "there_construction", name: "There 構文", desc: "There is a problem. の There は置き物。意味上の主語は動詞の後ろ(a problem)。" },
  { id: "inverted_if", name: "if の省略倒置", desc: "Should you require assistance = If you should require...。if が消えて助動詞が文頭に出る。" },
  { id: "negative_inversion", name: "否定語句の倒置", desc: "Never have I seen... / Not only does it...。否定語が文頭に来ると疑問文の語順になる。" },
  { id: "locative_inversion", name: "場所句などの倒置", desc: "Attached is the report. / Enclosed is...。場所や状態が文頭に出て S と V がひっくり返る。ビジネスメール頻出。" },
  { id: "relative_omission", name: "関係代名詞の省略", desc: "The item (which) you ordered...。名詞の直後にいきなり S + V が来たら関係代名詞の省略を疑う。" },
  { id: "apposition", name: "同格・挿入", desc: "Mr. Tanaka, our sales manager, will...。S と V の間にカンマで説明が挟まり、主語が長く見える。" },
];
const SPECIAL_NUM = Object.fromEntries(SPECIALS.map((s, i) => [s.id, i + 1]));

const source = document.getElementById("source");
const result = document.getElementById("result");
const translation = document.getElementById("translation");
const analyzeBtn = document.getElementById("analyze");
const tooltip = document.getElementById("tooltip");
const popupToggle = document.getElementById("popup-toggle");
const toggleAllBtn = document.getElementById("toggle-all");
const revealAllBtn = document.getElementById("reveal-all");
const progress = document.getElementById("progress");
const main = document.querySelector("main");

let lastAnalysis = null; // 直近の分析結果(表示モード切替時に再描画するため保持)

analyzeBtn.addEventListener("click", async () => {
  const text = source.value.trim();
  if (!text) {
    result.innerHTML = '<p class="placeholder">英文を入力してください。</p>';
    return;
  }

  analyzeBtn.disabled = true;
  analyzeBtn.textContent = "分析中…";
  progress.hidden = false;
  try {
    const res = await fetch(API_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text }),
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error(err.error || `サーバーエラー (${res.status})`);
    }
    lastAnalysis = await res.json();
    render();
  } catch (e) {
    result.innerHTML = "";
    const p = document.createElement("p");
    p.className = "error";
    p.textContent = `分析に失敗しました: ${e.message}`;
    result.appendChild(p);
  } finally {
    analyzeBtn.disabled = false;
    analyzeBtn.textContent = "分析 →";
    progress.hidden = true;
  }
});

document.querySelectorAll('input[name="linemode"]').forEach((radio) => {
  radio.addEventListener("change", render);
});

function lineMode() {
  return document.querySelector('input[name="linemode"]:checked').value;
}

// AIがセグメント間の空白を落とすことがあるため、コード側で補完する。
// 前が空白で終わらず、次が空白でも閉じ記号でもない場合にスペースが必要。
function needsSpace(prevText, nextText) {
  if (!prevText || !nextText) return false;
  if (/[\s([{"'‘“/-]$/.test(prevText)) return false;
  if (/^[\s.,;:!?)\]}"'’”%/-]/.test(nextText)) return false;
  return true;
}

function render() {
  if (!lastAnalysis) return;
  result.innerHTML = "";

  if (lineMode() === "split") {
    for (const [i, sentence] of lastAnalysis.sentences.entries()) {
      const p = document.createElement("p");
      p.appendChild(buildSentence(sentence, i));
      result.appendChild(p);
    }
  } else {
    // 元の改行のまま: 入力テキスト内で各文の位置を探し、文間の空白・改行を復元する
    const original = source.value;
    let cursor = 0;
    const container = document.createElement("p");
    for (const [i, sentence] of lastAnalysis.sentences.entries()) {
      const plain = sentence.segments.map((s) => s.text).join("");
      const head = sentence.segments[0].text.slice(0, 20);
      const idx = original.indexOf(head, cursor);
      if (idx >= 0) {
        // 文間の区切りは空白・改行のみ復元する(それ以外が挟まると重複表示になるため)
        const gap = original.slice(cursor, idx);
        container.appendChild(document.createTextNode(/^\s*$/.test(gap) ? gap : " "));
        // 文の終わり位置を、空白の揺れを許容しながら元テキスト上で特定する
        const end = matchEnd(original, idx, plain);
        cursor = end >= 0 ? end : idx + head.length;
      } else {
        container.appendChild(document.createTextNode(" "));
      }
      container.appendChild(buildSentence(sentence, i));
    }
    result.appendChild(container);
  }

  renderTranslation();
  updateSpecialPanel();
}

// original の startIdx から plain を、空白の有無・種類の違いを無視して照合し、
// 一致した終端位置を返す(照合できなければ -1)
function matchEnd(original, startIdx, plain) {
  let i = startIdx;
  let j = 0;
  while (j < plain.length) {
    if (i < original.length && original[i] === plain[j]) {
      i++;
      j++;
    } else if (i < original.length && /\s/.test(original[i])) {
      i++;
    } else if (/\s/.test(plain[j])) {
      j++;
    } else {
      return -1;
    }
  }
  return i;
}

function buildSentence(sentence, idx) {
  const span = document.createElement("span");
  span.className = "sentence";
  span.dataset.idx = idx;
  span.dataset.pattern = sentence.pattern;
  span.dataset.explanation = sentence.explanation;

  let prevText = "";
  for (const seg of sentence.segments) {
    if (needsSpace(prevText, seg.text)) {
      span.appendChild(document.createTextNode(" "));
    }
    if (seg.role === "NONE") {
      span.appendChild(document.createTextNode(seg.text));
    } else {
      const mark = document.createElement("span");
      mark.className = `role-${seg.role}`;
      mark.dataset.role = seg.role;
      mark.textContent = seg.text;
      span.appendChild(mark);
    }
    prevText = seg.text;
  }

  // 特殊構文の [※n] マーカー
  const specials = sentence.special || [];
  span.dataset.specials = specials.join(" ");
  for (const sp of specials) {
    if (!SPECIAL_NUM[sp]) continue;
    const ref = document.createElement("button");
    ref.type = "button";
    ref.className = "ref";
    ref.dataset.special = sp;
    ref.textContent = `※${SPECIAL_NUM[sp]}`;
    span.appendChild(ref);
  }
  return span;
}

// ---- 和訳窓(ぼかし表示、クリックで1文ずつ答え合わせ) ----

function renderTranslation() {
  translation.innerHTML = "";
  for (const [i, sentence] of lastAnalysis.sentences.entries()) {
    const p = document.createElement("p");
    const tr = document.createElement("span");
    tr.className = "tr masked";
    tr.dataset.idx = i;
    tr.textContent = sentence.translation || "";
    p.appendChild(tr);
    translation.appendChild(p);
  }
  syncRevealLabel();
}

translation.addEventListener("click", (e) => {
  const tr = e.target.closest(".tr");
  if (!tr) return;
  tr.classList.toggle("masked");
  syncRevealLabel();
});

revealAllBtn.addEventListener("click", () => {
  const trs = translation.querySelectorAll(".tr");
  const anyMasked = [...trs].some((t) => t.classList.contains("masked"));
  trs.forEach((t) => t.classList.toggle("masked", !anyMasked));
  syncRevealLabel();
});

function syncRevealLabel() {
  const trs = translation.querySelectorAll(".tr");
  const anyMasked = [...trs].some((t) => t.classList.contains("masked"));
  revealAllBtn.textContent = anyMasked ? "全部見せる" : "全部隠す";
}

// ---- 英文⇔和文の文単位の連動ハイライト ----

function syncPair(container, other, selector) {
  container.addEventListener("mouseover", (e) => {
    const el = e.target.closest(selector);
    if (!el) return;
    other
      .querySelector(`[data-idx="${el.dataset.idx}"]`)
      ?.classList.add("hover-sync");
  });
  container.addEventListener("mouseout", (e) => {
    const el = e.target.closest(selector);
    if (!el) return;
    other
      .querySelector(`[data-idx="${el.dataset.idx}"]`)
      ?.classList.remove("hover-sync");
  });
}

syncPair(result, translation, ".sentence");
syncPair(translation, result, ".tr");

// ---- 凡例トグル(要素ごとにハイライトON/OFF) ----

document.querySelectorAll("#legend [data-role]").forEach((btn) => {
  btn.addEventListener("click", () => {
    btn.classList.toggle("off");
    result.classList.toggle(`hide-${btn.dataset.role}`);
    syncToggleAllLabel();
  });
});

toggleAllBtn.addEventListener("click", () => {
  const buttons = document.querySelectorAll("#legend [data-role]");
  const anyVisible = [...buttons].some((b) => !b.classList.contains("off"));
  buttons.forEach((b) => {
    b.classList.toggle("off", anyVisible);
    result.classList.toggle(`hide-${b.dataset.role}`, anyVisible);
  });
  syncToggleAllLabel();
});

function syncToggleAllLabel() {
  const buttons = document.querySelectorAll("#legend [data-role]");
  const anyVisible = [...buttons].some((b) => !b.classList.contains("off"));
  toggleAllBtn.textContent = anyVisible ? "全部消す" : "全部表示";
}

// ---- 3窓のサイズ変更(仕切り2本のドラッグ) ----
// 左の仕切り: 左窓の幅を決め、残りを右2窓が均等に分け合う
// 右の仕切り: 右窓の幅を決め、残りを左2窓が均等に分け合う

document.querySelectorAll(".divider").forEach((divider) => {
  divider.addEventListener("pointerdown", (e) => {
    e.preventDefault();
    divider.classList.add("dragging");
    divider.setPointerCapture(e.pointerId);
  });

  divider.addEventListener("pointermove", (e) => {
    if (!divider.classList.contains("dragging")) return;
    const rect = main.getBoundingClientRect();
    const ratio = (e.clientX - rect.left) / rect.width;
    let cols;
    if (divider.id === "divider-left") {
      const r = Math.min(0.6, Math.max(0.15, ratio));
      cols = [r, (1 - r) / 2, (1 - r) / 2];
    } else {
      const r = Math.min(0.85, Math.max(0.4, ratio));
      cols = [r / 2, r / 2, 1 - r];
    }
    main.style.gridTemplateColumns = `${cols[0]}fr 6px ${cols[1]}fr 6px ${cols[2]}fr`;
  });

  divider.addEventListener("pointerup", (e) => {
    divider.classList.remove("dragging");
    divider.releasePointerCapture(e.pointerId);
  });
});

// ---- 特殊構文リスト(常設・点灯・相互ジャンプ) ----

const specialList = document.getElementById("special-list");

for (const [i, sp] of SPECIALS.entries()) {
  const li = document.createElement("li");
  li.dataset.special = sp.id;
  const num = document.createElement("span");
  num.className = "num";
  num.textContent = `※${i + 1}`;
  const desc = document.createElement("span");
  desc.className = "desc";
  desc.textContent = sp.desc;
  li.appendChild(num);
  li.appendChild(document.createTextNode(sp.name));
  li.appendChild(desc);
  specialList.appendChild(li);
}

// 分析結果に含まれる特殊構文だけリストを点灯させる
function updateSpecialPanel() {
  const present = new Set(
    (lastAnalysis?.sentences || []).flatMap((s) => s.special || [])
  );
  for (const li of specialList.children) {
    li.classList.toggle("lit", present.has(li.dataset.special));
  }
}

function flash(el) {
  el.classList.remove("flash");
  void el.offsetWidth; // アニメーション再生をリセット
  el.classList.add("flash");
}

// 本文の [※n] → リストの該当項目へ
result.addEventListener("click", (e) => {
  const ref = e.target.closest(".ref");
  if (!ref) return;
  const li = specialList.querySelector(`[data-special="${ref.dataset.special}"]`);
  if (!li) return;
  document.getElementById("specials").open = true;
  li.scrollIntoView({ behavior: "smooth", block: "center" });
  flash(li);
});

// リストの項目 → 本文の該当文へ
specialList.addEventListener("click", (e) => {
  const li = e.target.closest("li");
  if (!li || !li.classList.contains("lit")) return;
  const targets = [...result.querySelectorAll(".sentence")].filter((s) =>
    s.dataset.specials.split(" ").includes(li.dataset.special)
  );
  if (targets.length === 0) return;
  targets[0].scrollIntoView({ behavior: "smooth", block: "center" });
  targets.forEach(flash);
});

// ---- 結果窓を画像としてクリップボードにコピー ----

const copyBtn = document.getElementById("copy-shot");

copyBtn.addEventListener("click", async () => {
  copyBtn.disabled = true;
  try {
    const canvas = await html2canvas(result, { backgroundColor: "#1e1e1e" });
    const blob = await new Promise((r) => canvas.toBlob(r, "image/png"));
    await navigator.clipboard.write([new ClipboardItem({ "image/png": blob })]);
    copyBtn.textContent = "✓ コピーしました";
  } catch (err) {
    console.error(err);
    copyBtn.textContent = "✗ コピー失敗";
  } finally {
    copyBtn.disabled = false;
    setTimeout(() => (copyBtn.textContent = "📷 分析結果をスクショ"), 2000);
  }
});

// ---- 文型ポップアップ ----

result.addEventListener("mousemove", (e) => {
  const sentence = e.target.closest(".sentence");
  if (!sentence || !popupToggle.checked) {
    tooltip.hidden = true;
    return;
  }
  tooltip.innerHTML = "";

  // カーソル直下の要素(S/V/O/C/A)があれば1行目に表示
  const mark = e.target.closest("[data-role]");
  if (mark) {
    const role = mark.dataset.role;
    const roleLine = document.createElement("div");
    roleLine.className = `role-line role-${role}`;
    roleLine.textContent =
      role === "CONN" ? ROLE_LABELS[role] : `${role}: ${ROLE_LABELS[role]}`;
    tooltip.appendChild(roleLine);
  }

  const strong = document.createElement("strong");
  strong.textContent = `${sentence.dataset.pattern}型`;
  tooltip.appendChild(strong);
  tooltip.appendChild(document.createTextNode(" " + sentence.dataset.explanation));
  tooltip.hidden = false;

  const margin = 12;
  let x = e.clientX + margin;
  let y = e.clientY + margin;
  const rect = tooltip.getBoundingClientRect();
  if (x + rect.width > window.innerWidth) x = e.clientX - rect.width - margin;
  if (y + rect.height > window.innerHeight) y = e.clientY - rect.height - margin;
  tooltip.style.left = `${x}px`;
  tooltip.style.top = `${y}px`;
});

result.addEventListener("mouseleave", () => {
  tooltip.hidden = true;
});
