// web_search 工具：批量执行搜索查询，自动选源（Exa -> Brave -> OpenAI，Codex 会话优先 OpenAI）或显式指定 provider。
import type { AgentToolResult, ExtensionContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { StringEnum } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { loadWebSearchConfig, resolveMaxInlineContentChars } from "../config.ts";
import { fetchAllContent } from "../fetch/index.ts";
import { generateSearchSummary } from "../model/summary.ts";
import { normalizeProviderSelection, resolveRequestedProvider, search } from "../search/index.ts";
import { generateId, storeResult, type QueryResultData } from "../content/storage.ts";
import { SEARCH_PROVIDER_IDS, type SearchOptions } from "../types.ts";
import { createCompactToolRenderers, detailNumber, detailText, positiveInt, quoteCompact, truncateSingleLine, type CompactSummaryInput } from "./render.ts";

function normalizeQueryList(raw: unknown[]): string[] {
  const normalized: string[] = [];
  for (const query of raw) {
    if (typeof query !== "string") continue;
    const trimmed = query.trim();
    if (trimmed) normalized.push(trimmed);
  }
  return normalized;
}

function normalizeRecencyFilter(value: unknown): SearchOptions["recencyFilter"] {
  return value === "day" || value === "week" || value === "month" || value === "year" ? value : undefined;
}

async function runSearchQueries<T>(queries: string[], run: (query: string) => Promise<T>): Promise<T[]> {
  const CONCURRENCY = 3;
  const results: T[] = new Array(queries.length);
  let index = 0;
  async function worker() {
    for (;;) {
      const current = index++;
      if (current >= queries.length) return;
      results[current] = await run(queries[current]);
    }
  }
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, queries.length) }, worker));
  return results;
}

const ProviderSchema = Type.Union([
  StringEnum(["auto", ...SEARCH_PROVIDER_IDS] as const),
  Type.Array(StringEnum(SEARCH_PROVIDER_IDS), { minItems: 1 }),
], { description: `Search provider or list of providers to search simultaneously; supported: ${SEARCH_PROVIDER_IDS.join(", ")}. Omit to use the configured default.` });

const WebSearchParams = Type.Object({
  query: Type.Optional(Type.String({ description: "Single search query. For research tasks, prefer 'queries' with multiple varied angles instead." })),
  queries: Type.Optional(Type.Array(Type.String(), { description: "Multiple queries searched concurrently, each returning source-linked results. Prefer this for research — vary phrasing, scope, and angle across 2-4 queries." })),
  numResults: Type.Optional(Type.Integer({ minimum: 1, maximum: 20, description: "Results per query (default: 5, max: 20)" })),
  includeContent: Type.Optional(Type.Boolean({ description: "Fetch full page content in the background for each result" })),
  recencyFilter: Type.Optional(StringEnum(["day", "week", "month", "year"] as const, { description: "Filter by recency" })),
  domainFilter: Type.Optional(Type.Array(Type.String(), { description: "Limit to domains (prefix with - to exclude)" })),
  provider: Type.Optional(ProviderSchema),
  workflow: Type.Optional(StringEnum(["none", "auto-summary"] as const, { description: "none (default) = return raw results; auto-summary = generate a summary using the current Pi model without interactive review" })),
});

function formatWebSearchCall(args: { query?: string; queries?: string[]; numResults?: number }): string {
  const raw = Array.isArray(args.queries) ? args.queries : args.query !== undefined ? [args.query] : [];
  const queries = raw.filter((query): query is string => typeof query === "string").map((query) => query.trim()).filter(Boolean);
  if (queries.length === 0) return "";
  const body = queries.map((query) => quoteCompact(query)).join(", ");
  const num = positiveInt(args.numResults);
  return num === undefined ? body : `${body} (num=${num})`;
}

function summarizeWebSearch(input: CompactSummaryInput<unknown>): { failed: boolean; text: string } {
  const details = input.details;
  if (input.isPartial) return { failed: false, text: details?.phase === "generating-summary" ? "Generating summary" : "Running" };
  const queryCount = detailNumber(details, "queryCount");
  const successful = detailNumber(details, "successfulQueries");
  const totalResults = detailNumber(details, "totalResults");
  const error = detailText(details, "error");
  const failed = input.isError || Boolean(error) || (queryCount > 0 && successful === 0);
  if (failed) return { failed: true, text: error ? truncateSingleLine(error, 80) : queryCount > 0 ? `0/${queryCount} queries` : "" };
  const results = `${totalResults} ${totalResults === 1 ? "result" : "results"}`;
  if (queryCount > 1) return { failed: false, text: `${successful}/${queryCount} queries, ${results}` };
  return { failed: false, text: results };
}

/** createWebSearchTool 构造 web_search 工具定义 */
export function createWebSearchTool(): ToolDefinition<typeof WebSearchParams> {
  return {
    name: "web_search",
    label: "Web Search",
    description: `Search the web with Brave, Exa, or OpenAI. Provider arrays run simultaneously. By default, returns source-linked search results or provider answers. For comprehensive research, prefer queries (plural) with 2-4 varied angles over a single query. When includeContent is true, full page content is fetched in the background. Set workflow to "auto-summary" to generate a summary using the current Pi model. The configured provider is used when provider is omitted or set to auto.`,
    promptSnippet: "Use for web research questions. Prefer {queries:[...]} with 2-4 varied angles over a single query for broader coverage. Omit provider unless explicitly overriding the configured default.",
    parameters: WebSearchParams,
    ...createCompactToolRenderers("web_search", { formatCall: formatWebSearchCall, summarize: summarizeWebSearch }),
    async execute(_callId, params, signal, onUpdate, ctx) {
      const rawQueryList = Array.isArray(params.queries) ? params.queries : params.query !== undefined ? [params.query] : [];
      const queryList = normalizeQueryList(rawQueryList);
      if (queryList.length === 0) {
        return { content: [{ type: "text", text: "Error: No query provided. Use 'query' or 'queries' parameter." }], details: { error: "No query provided" } };
      }

      let provider: ReturnType<typeof resolveRequestedProvider>;
      try {
        provider = params.provider !== undefined ? normalizeProviderSelection(params.provider) : resolveRequestedProvider(undefined);
      } catch (err) {
        const error = err instanceof Error ? err.message : String(err);
        return { content: [{ type: "text", text: `Error: ${error}` }], details: { error } };
      }

      const recencyFilter = normalizeRecencyFilter(params.recencyFilter);
      let completed = 0;
      const queryResponses = await runSearchQueries(queryList, async (query) => {
        signal?.throwIfAborted();
        onUpdate?.({ content: [{ type: "text", text: `Searching "${query}" (${completed}/${queryList.length} complete)...` }], details: { phase: "search", progress: completed / queryList.length } });
        try {
          const response = await search(query, {
            numResults: params.numResults,
            recencyFilter,
            domainFilter: params.domainFilter,
            includeContent: params.includeContent,
            signal,
          }, provider, ctx);
          return { query, answer: response.answer, results: response.results, error: null, provider: response.provider } satisfies QueryResultData;
        } catch (err) {
          if (signal?.aborted) throw err;
          const message = err instanceof Error ? err.message : String(err);
          return { query, answer: "", results: [], error: message } satisfies QueryResultData;
        } finally {
          completed++;
        }
      });

      const allUrls: string[] = [];
      for (const response of queryResponses) for (const result of response.results) if (!allUrls.includes(result.url)) allUrls.push(result.url);

      let inlineContentText = "";
      if (params.includeContent && allUrls.length > 0) {
        try {
          const fetched = await fetchAllContent(allUrls, signal);
          inlineContentText = fetched.map((f) => (f.error ? `\n\n### ${f.url}\nError: ${f.error}` : `\n\n### ${f.title || f.url}\n${f.content.slice(0, 5000)}`)).join("");
        } catch {
          // includeContent 失败不影响搜索结果本身
        }
      }

      let summaryText: string | undefined;
      let summaryMeta: { model: string | null; fallbackUsed: boolean } | undefined;
      if (params.workflow === "auto-summary" && ctx) {
        onUpdate?.({ content: [{ type: "text", text: "Generating summary..." }], details: { phase: "generating-summary" } });
        const generated = await generateSearchSummary(queryResponses, ctx, signal);
        summaryText = generated.summary;
        summaryMeta = generated.meta;
      }

      const responseId = generateId();
      storeResult(responseId, { id: responseId, type: "search", timestamp: Date.now(), queries: queryResponses });

      const successfulQueries = queryResponses.filter((r) => !r.error).length;
      const totalResults = queryResponses.reduce((sum, r) => sum + r.results.length, 0);
      const maxInlineChars = resolveMaxInlineContentChars(loadWebSearchConfig());

      const outputSections = queryResponses.map((r) => {
        if (r.error) return `## "${r.query}"\nError: ${r.error}`;
        const sourceLines = r.results.map((s, i) => `${i + 1}. ${s.title} (${s.url})${s.snippet ? `\n   ${s.snippet}` : ""}`).join("\n");
        return `## "${r.query}" (${r.provider ?? "unknown"})\n${r.answer || "(no answer text returned)"}\n\nSources:\n${sourceLines || "  none"}`;
      });
      let text = outputSections.join("\n\n");
      if (summaryText) text = `# Summary\n\n${summaryText}\n\n---\n\n${text}`;
      if (inlineContentText) text += `\n\n---\nFetched content:${inlineContentText}`;
      if (text.length > maxInlineChars) text = `${text.slice(0, maxInlineChars)}\n\n---\nTruncated at ${maxInlineChars} chars. Use get_search_content({ responseId: "${responseId}" }) to retrieve more.`;

      return {
        content: [{ type: "text", text }],
        details: { responseId, queryCount: queryList.length, successfulQueries, totalResults, ...(summaryMeta ? { summary: summaryMeta } : {}) },
      } satisfies AgentToolResult<Record<string, unknown>>;
    },
  };
}
