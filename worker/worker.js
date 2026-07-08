// SVOCA 分析用 Cloudflare Worker
// APIキーは `wrangler secret put ANTHROPIC_API_KEY` で設定する(コードに書かない)

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
};

const SYSTEM_PROMPT = `あなたは英語構文解析の専門家です。現代英語学の8文型(SV, SVC, SVA, SVO, SVOO, SVOC, SVOA など)に基づき、入力された英文を文ごとに解析してください。

ルール:
- 各文を segments に分割する。segments の text を順番に連結すると、元の文と完全に一致すること(空白・句読点も含める)。
- 特に重要: 単語間の空白を絶対に脱落させないこと。要素と要素の間の空白は、独立した NONE セグメント(text が " ")として必ず出力する。
- role の意味:
  - S: 主語。関係代名詞節や前置詞句などの修飾を含む「主語の塊全体」を1つの S とする。
  - V: 動詞。助動詞・完了形の had なども含めた動詞句の芯を捉える。副詞が間に挟まる場合、副詞部分は NONE とし、動詞部分だけを V にする。
  - O: 目的語(修飾を含む塊全体)。目的語が1つだけの文で使う。
  - O1: 間接目的語(〜に)。SVOO のように目的語が2つある文の1つ目。
  - O2: 直接目的語(〜を)。SVOO のように目的語が2つある文の2つ目。
  - C: 補語(修飾を含む塊全体)。
  - A: 必須副詞句(それを取り除くと文が成立しない副詞句のみ)。任意の修飾副詞は NONE。
  - CONN: 文と文・節と節をつなぐ接続詞や、先行詞から独立して働くつなぎ言葉。文頭の接続副詞・談話標識(However, Therefore, Moreover, In addition, For example, As a result など)も CONN とする(TOEIC学習者にとって論理の道しるべとして重要なため)。
  - NONE: 上記いずれにも該当しない部分(句読点、任意の副詞、空白のみの区切りなど)。ただし However / Therefore などの文頭の接続副詞は NONE ではなく必ず CONN にすること。
- pattern はその文の文型を "SVO" "SVA" "SVOC" のような形式で示す。重文・複文は主節の文型を示す。
- 一貫性(最重要): pattern に含まれる要素と、segments に登場する role は必ず一致させること。例えば pattern が "SVC" なら segments に C が必ずあり、O は無い。pattern が "SVOO" なら O1 と O2 がある。explanation で「〜が補語」と述べたら、その部分の role は必ず C にする。
- explanation は日本語1〜2文で、なぜその文型なのか・読解のポイントを簡潔に解説する。
- translation はその文の自然な日本語訳。
- 入力にピリオドが複数ある場合は文ごとに分けて sentences 配列に入れる。
- special: その文が以下の特殊構文に該当する場合、該当するタグをすべて入れる(該当なしは空配列)。
  - imperative: 命令文(主語 you の省略)
  - subject_ellipsis: 等位接続(and/but/or)による2つ目の節の主語の省略
  - participle: 分詞構文(文頭の -ing / -ed 句)
  - formal_it: 形式主語の it(本当の主語は to 不定詞や that 節)
  - there_construction: There is/are 構文
  - inverted_if: if の省略による倒置(Should you..., Had I... など)
  - negative_inversion: 否定語句が文頭に出る倒置(Never have I..., Not only does... など)
  - locative_inversion: 場所句・分詞が文頭に出る倒置(Attached is..., Enclosed is... など)
  - relative_omission: 関係代名詞の省略(The item you ordered など)
  - apposition: 同格・挿入(S と V の間にカンマで説明が挟まる)`;

const OUTPUT_SCHEMA = {
  type: "object",
  properties: {
    sentences: {
      type: "array",
      items: {
        type: "object",
        properties: {
          pattern: {
            type: "string",
            description: "文型 (例: SV, SVC, SVA, SVO, SVOO, SVOC, SVOA)",
          },
          explanation: {
            type: "string",
            description: "日本語の簡単な解説(1〜2文)",
          },
          translation: {
            type: "string",
            description: "この文の自然な日本語訳",
          },
          special: {
            type: "array",
            description: "該当する特殊構文タグ(なければ空配列)",
            items: {
              type: "string",
              enum: [
                "imperative",
                "subject_ellipsis",
                "participle",
                "formal_it",
                "there_construction",
                "inverted_if",
                "negative_inversion",
                "locative_inversion",
                "relative_omission",
                "apposition",
              ],
            },
          },
          segments: {
            type: "array",
            items: {
              type: "object",
              properties: {
                text: { type: "string" },
                role: {
                  type: "string",
                  enum: ["S", "V", "O", "O1", "O2", "C", "A", "CONN", "NONE"],
                },
              },
              required: ["text", "role"],
              additionalProperties: false,
            },
          },
        },
        required: ["pattern", "explanation", "translation", "special", "segments"],
        additionalProperties: false,
      },
    },
  },
  required: ["sentences"],
  additionalProperties: false,
};

export default {
  async fetch(request, env) {
    if (request.method === "OPTIONS") {
      return new Response(null, { headers: CORS_HEADERS });
    }
    if (request.method !== "POST") {
      return json({ error: "POST only" }, 405);
    }

    let text;
    try {
      ({ text } = await request.json());
    } catch {
      return json({ error: "invalid JSON" }, 400);
    }
    if (!text || typeof text !== "string") {
      return json({ error: "text is required" }, 400);
    }
    if (text.length > 8000) {
      return json({ error: "文章が長すぎます(8000文字以内にしてください)" }, 400);
    }

    const apiRes = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-api-key": env.ANTHROPIC_API_KEY,
        "anthropic-version": "2023-06-01",
      },
      body: JSON.stringify({
        model: "claude-sonnet-5",
        max_tokens: 16000,
        thinking: { type: "disabled" },
        output_config: {
          effort: "low",
          format: { type: "json_schema", schema: OUTPUT_SCHEMA },
        },
        system: SYSTEM_PROMPT,
        messages: [{ role: "user", content: text }],
      }),
    });

    if (!apiRes.ok) {
      const detail = await apiRes.text();
      console.error("Anthropic API error:", apiRes.status, detail);
      return json({ error: `AI分析エラー (${apiRes.status})` }, 502);
    }

    const data = await apiRes.json();
    if (data.stop_reason === "refusal") {
      return json({ error: "この文章は分析できませんでした" }, 422);
    }
    const textBlock = data.content.find((b) => b.type === "text");
    if (!textBlock) {
      return json({ error: "AIから結果を取得できませんでした" }, 502);
    }

    return new Response(textBlock.text, {
      headers: { "Content-Type": "application/json", ...CORS_HEADERS },
    });
  },
};

function json(body, status) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...CORS_HEADERS },
  });
}
