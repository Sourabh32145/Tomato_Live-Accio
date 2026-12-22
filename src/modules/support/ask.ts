// AI support. The model answers in plain words by calling tools that read real data.
// Guardrails: status and ETA come from the database, never from the model; an answer that names a
// different status than the real one is discarded; any failure falls back to a template answer.
import OpenAI from "openai";
import type { ChatCompletionMessageParam } from "openai/resources/chat/completions";
import type { Config } from "../../config.js";
import type { Db } from "../../db/pool.js";
import type { DispatchContext } from "../dispatch/context.js";
import { getVisibleOrder, type Actor } from "../orders/service.js";
import { ORDER_STATUSES } from "../orders/stateMachine.js";
import { snapshot } from "../tracking/publisher.js";
import { classifyDelay, DELAY_TEXT, type DelayCategory, type TimelineEvent } from "./delays.js";
import { runTool, TOOL_DEFINITIONS, type ToolDeps } from "./tools.js";

const MAX_TOOL_ROUNDS = 4;
const TIMEOUT_MS = 8000;

const SYSTEM_PROMPT = [
  "You are the support assistant for a food delivery service.",
  "Answer the user's question in two or three short sentences.",
  "Use only facts returned by the tools. If a tool returns an error or no data, say you cannot find it.",
  "Never state an order status unless a tool returned it. Never guess an ETA.",
  "Do not mention tools or internal fields.",
].join(" ");

export interface AskInput {
  question: string;
  orderId?: string;
}

export interface AskResult {
  answer: string;
  order_id: string | null;
  status: string | null;
  eta_seconds: number | null;
  delay: DelayCategory | null;
  tools_used: string[];
  source: "llm" | "template";
}

export interface AskDeps {
  db: Db;
  config: Config;
  ctx: DispatchContext | null;
  llm?: OpenAI | null; // injected in tests; built from config when absent
}

export function createLlm(config: Config): OpenAI | null {
  if (!config.DEEPSEEK_API_KEY) return null;
  return new OpenAI({ apiKey: config.DEEPSEEK_API_KEY, baseURL: config.DEEPSEEK_BASE_URL, maxRetries: 0 });
}

// Facts from the database, used for the response fields and for the template answer.
interface Facts {
  orderId: string;
  status: string;
  paymentStatus: string;
  riderAssigned: boolean;
  etaSeconds: number | null;
  delay: DelayCategory;
}

async function loadFacts(deps: AskDeps, actor: Actor, orderId: string): Promise<Facts> {
  const order = await getVisibleOrder(deps.db, orderId, actor);
  const events = (
    await deps.db.query<TimelineEvent>("SELECT type, at FROM order_events WHERE order_id = $1 ORDER BY at, id", [orderId])
  ).rows;
  const live = deps.ctx ? await snapshot(deps.ctx, orderId) : null;
  return {
    orderId,
    status: order.status,
    paymentStatus: order.payment_status,
    riderAssigned: order.rider_id !== null,
    etaSeconds: live?.eta_seconds ?? null,
    delay: classifyDelay({ status: order.status, payment_status: order.payment_status, events, now: new Date() }),
  };
}

// Plain answer built only from facts. Used whenever the model is unavailable or its answer is rejected.
export function templateAnswer(facts: Facts | null): string {
  if (!facts) return "Please give me the order id so I can check its status.";
  const parts = [`Order ${facts.orderId} is ${facts.status.toLowerCase().replace("_", " ")}.`];
  parts.push(facts.riderAssigned ? "A rider is assigned." : "No rider is assigned yet.");
  if (facts.etaSeconds !== null) parts.push(`The estimated arrival is about ${Math.max(1, Math.round(facts.etaSeconds / 60))} minutes.`);
  if (facts.delay !== "ON_TIME") parts.push(`There is a delay: ${DELAY_TEXT[facts.delay]}.`);
  return parts.join(" ");
}

// Rejects an answer that names an order status other than the real one.
export function answerIsGrounded(answer: string, realStatus: string): boolean {
  const named = answer.match(/\b[A-Z_]{4,}\b/g) ?? [];
  return named.every((word) => !(ORDER_STATUSES as readonly string[]).includes(word) || word === realStatus);
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const limit = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("LLM timed out")), ms);
  });
  return Promise.race([promise, limit]).finally(() => clearTimeout(timer));
}

// Runs the tool-calling loop. Returns the answer text and the tool names used, or null if no answer.
async function runModel(
  llm: OpenAI,
  model: string,
  question: string,
  deps: AskDeps,
  actor: Actor,
): Promise<{ text: string | null; toolsUsed: string[] }> {
  const toolDeps: ToolDeps = { db: deps.db, ctx: deps.ctx };
  const toolsUsed: string[] = [];
  const messages: ChatCompletionMessageParam[] = [
    { role: "system", content: SYSTEM_PROMPT },
    { role: "user", content: question },
  ];

  for (let round = 0; round <= MAX_TOOL_ROUNDS; round++) {
    const res = await llm.chat.completions.create({
      model,
      messages,
      tools: TOOL_DEFINITIONS,
      temperature: 0,
    });
    const msg = res.choices[0]?.message;
    if (!msg) return { text: null, toolsUsed };
    if (!msg.tool_calls || msg.tool_calls.length === 0) {
      return { text: msg.content ?? null, toolsUsed };
    }
    if (round === MAX_TOOL_ROUNDS) break;

    messages.push(msg);
    for (const call of msg.tool_calls) {
      if (call.type !== "function") continue;
      toolsUsed.push(call.function.name);
      let result: unknown;
      try {
        const args = JSON.parse(call.function.arguments || "{}") as Record<string, unknown>;
        result = await runTool(call.function.name, args, toolDeps, actor);
      } catch (err) {
        // Visibility errors and bad arguments both become plain "not found" results for the model.
        result = { error: err instanceof Error && "statusCode" in err && err.statusCode === 404 ? "not found" : "tool failed" };
      }
      messages.push({ role: "tool", tool_call_id: call.id, content: JSON.stringify(result) });
    }
  }
  return { text: null, toolsUsed };
}

export async function askSupport(deps: AskDeps, actor: Actor, input: AskInput): Promise<AskResult> {
  // Facts for the response fields. A foreign or unknown order id throws 404 here, before any model call.
  const facts = input.orderId ? await loadFacts(deps, actor, input.orderId) : null;

  const llm = deps.llm !== undefined ? deps.llm : createLlm(deps.config);
  let answer: string | null = null;
  let toolsUsed: string[] = [];
  let source: AskResult["source"] = "template";

  if (llm) {
    try {
      // The model must know which order the question is about, or it will ask for the id again.
      const prompt = input.orderId ? `${input.question}\n(Order id: ${input.orderId})` : input.question;
      const out = await withTimeout(runModel(llm, deps.config.DEEPSEEK_MODEL, prompt, deps, actor), TIMEOUT_MS);
      toolsUsed = out.toolsUsed;
      if (out.text && (!facts || answerIsGrounded(out.text, facts.status))) {
        answer = out.text.trim();
        source = "llm";
      }
    } catch {
      // Timeout, network or model error: the template below answers instead.
    }
  }

  return {
    answer: answer ?? templateAnswer(facts),
    order_id: facts?.orderId ?? null,
    status: facts?.status ?? null,
    eta_seconds: facts?.etaSeconds ?? null,
    delay: facts?.delay ?? null,
    tools_used: toolsUsed,
    source,
  };
}
