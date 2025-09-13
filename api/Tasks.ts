 // api/ask.ts
import type { VercelRequest, VercelResponse } from "@vercel/node";

const OPENAI_API_KEY = process.env.OPENAI_API_KEY!;
const AIRTABLE_TOKEN = process.env.AIRTABLE_TOKEN!;
const AIRTABLE_BASE_ID = process.env.AIRTABLE_BASE_ID!;

const AT = {
  ratings: `https://api.airtable.com/v0/${AIRTABLE_BASE_ID}/Ratings`,
  memories: `https://api.airtable.com/v0/${AIRTABLE_BASE_ID}/Memories`,
};

async function atGet(tableUrl: string, pageSize = 50) {
  const r = await fetch(`${tableUrl}?pageSize=${pageSize}`, {
    headers: { Authorization: `Bearer ${AIRTABLE_TOKEN}` },
  });
  if (!r.ok) throw new Error(`Airtable ${r.status}`);
  const j = await r.json();
  return (j.records || []).map((rec: any) => rec.fields);
}

export default async function handler(req: VercelRequest, res: VercelResponse) {
  try {
    const body = typeof req.body === "string" ? JSON.parse(req.body) : req.body;
    const message = body?.message;
    if (!message) return res.status(400).json({ error: "Missing message" });

    // 1) Pull context from Airtable
    const [ratings, memories] = await Promise.all([
      atGet(AT.ratings, 60),
      atGet(AT.memories, 60),
    ]);

    // 2) Build system context (short + concrete)
    const rList = ratings.slice(0, 12).map((r: any) =>
      `- [${r.Domain}] ${r.Title} → ${r.Score_10 ?? ""}/10 ${r.Mood_Tags ? `(${(r.Mood_Tags||[]).join(", ")})` : ""}`
    ).join("\n");

    const mList = memories.slice(0, 10).map((m: any) =>
      `- (${m.Type}) ${m.Text}`
    ).join("\n");

    const system = `You are Corey's Taste Oracle. Use history and preferences below.
Respect boundaries. Prefer the user's patterns over generic consensus.
Always suggest memory updates if the user expresses a strong opinion.

# RATINGS
${rList || "(none yet)"}

# MEMORIES
${mList || "(none yet)"}
`;

    // 3) Ask OpenAI for a JSON-shaped answer
    const oa = await fetch("https://api.openai.com/v1/chat/completions", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${OPENAI_API_KEY}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: "gpt-4o",
        response_format: {
          type: "json_schema",
          json_schema: {
            name: "TasteReply",
            schema: {
              type: "object",
              additionalProperties: false,
              properties: {
                answer_markdown: { type: "string" },
                follow_up_question: { type: "string" },
                memory_proposals: {
                  type: "object",
                  additionalProperties: false,
                  properties: {
                    new_ratings: {
                      type: "array",
                      items: {
                        type: "object",
                        properties: {
                          domain: { type: "string" },
                          title: { type: "string" },
                          score_10: { type: "integer" },
                          review_blurb: { type: "string" },
                          mood_tags: { type: "array", items: { type: "string" } },
                          context: { type: "string" }
                        },
                        required: ["domain", "title", "score_10"]
                      }
                    },
                    new_memories: {
                      type: "array",
                      items: {
                        type: "object",
                        properties: {
                          type: { type: "string" },
                          text: { type: "string" },
                          weight: { type: "number" }
                        },
                        required: ["type", "text"]
                      }
                    }
                  }
                }
              },
              required: ["answer_markdown"]
            },
            strict: true
          }
        },
        messages: [
          { role: "system", content: system },
          { role: "user", content: message }
        ]
      }),
    });

    if (!oa.ok) throw new Error(`OpenAI ${oa.status} ${await oa.text()}`);
    const data = await oa.json();
    const content = data?.choices?.[0]?.message?.content;
    const parsed = content ? JSON.parse(content) : { answer_markdown: "No answer." };

    // 4) Write any proposed updates back to Airtable
    const proposals = parsed.memory_proposals || {};
    async function atPost(tableUrl: string, rows: any[]) {
      if (!rows?.length) return;
      await fetch(tableUrl, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${AIRTABLE_TOKEN}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ records: rows.map((fields) => ({ fields })) }),
      });
    }

    if (proposals.new_ratings?.length) {
      await atPost(AT.ratings, proposals.new_ratings.map((r: any) => ({
        Domain: r.domain,
        Title: r.title,
        Score_10: r.score_10,
        Review: r.review_blurb || "",
        Date_Consumed: new Date().toISOString(),
        Mood_Tags: r.mood_tags || [],
        Context: r.context || ""
      })));
    }

    if (proposals.new_memories?.length) {
      await atPost(AT.memories, proposals.new_memories.map((m: any) => ({
        Type: m.type,
        Text: m.text,
        Weight: typeof m.weight === "number" ? m.weight : 0.5,
        Last_Seen: new Date().toISOString()
      })));
    }

    // 5) Return the answer
    return res.status(200).json({
      ok: true,
      answer_markdown: parsed.answer_markdown,
      follow_up_question: parsed.follow_up_question || null
    });
  } catch (e: any) {
    return res.status(500).json({ ok: false, error: e.message });
  }
}
