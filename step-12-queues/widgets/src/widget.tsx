// Shared by all three widgets: connecting to the host, the tool's input and
// result, theming, and small helpers.
//
// Only the standard MCP Apps API (@modelcontextprotocol/ext-apps) is used,
// nothing Claude-only or ChatGPT-only, so the same page works in both.
import { useState } from "react";
import { useApp, useHostStyles, type App } from "@modelcontextprotocol/ext-apps/react";
import "./widget.css";

// The parts of a tool result a widget uses.
export interface ToolResult {
  isError?: boolean;
  content?: { type: string; text?: string }[];
  structuredContent?: Record<string, unknown>;
}

// The tool's text, e.g. the error message the server wrote for people.
export function textOf(result: ToolResult): string {
  return result.content?.find((c) => c.type === "text")?.text ?? "Something went wrong.";
}

export interface WidgetState<T> {
  app: App | null;
  connected: boolean;
  connectError: Error | null;
  // What the model passed to the tool (its filters, for example).
  input: Record<string, unknown> | null;
  // The tool's structuredContent, once the host sends it.
  data: T | null;
  // The tool's error text, when the tool call failed.
  toolError: string | null;
}

export function useWidget<T>(name: string): WidgetState<T> {
  const [input, setInput] = useState<Record<string, unknown> | null>(null);
  const [data, setData] = useState<T | null>(null);
  const [toolError, setToolError] = useState<string | null>(null);

  const { app, isConnected, error } = useApp({
    appInfo: { name, version: "0.12.0" },
    capabilities: {},
    // Handlers are set BEFORE the app connects, so the first result isn't missed.
    onAppCreated: (created) => {
      created.ontoolinput = (params) => setInput((params.arguments as Record<string, unknown> | undefined) ?? {});
      created.ontoolresult = (params) => {
        const result = params as ToolResult;
        if (result.isError) {
          setToolError(textOf(result));
        } else {
          setToolError(null);
          setData((result.structuredContent as T | undefined) ?? null);
        }
      };
    },
  });
  // The host's colours, fonts and light or dark theme, so the widget looks
  // like part of the chat. widget.css falls back to its own colours.
  useHostStyles(app, app?.getHostContext());

  return { app, connected: isConnected, connectError: error, input, data, toolError };
}

// Money as the company's currency amount. The data carries no currency code,
// so it shows plain numbers with two decimals.
export const money = (n: number) => n.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });

// What every widget shows before its data arrives, or when it fails.
export function Status({ state }: { state: WidgetState<unknown> }) {
  if (state.connectError) return <p className="note error">This screen couldn't connect to the chat: {state.connectError.message}</p>;
  if (state.toolError) return <p className="note error">{state.toolError}</p>;
  return <p className="note">Loading…</p>;
}
