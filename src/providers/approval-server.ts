// Minimal stdio MCP server that Claude Code calls (--permission-prompt-tool) when a tool use needs
// approval. It forwards the request to the runner over a Unix socket (ROADMAP_APPROVAL_SOCKET), where
// the operator answers, and denies when the runner cannot be reached. No dependencies: it runs as a
// child of the claude CLI, outside the runner process.
import net from "node:net";
import readline from "node:readline";

interface ApprovalAnswer {
  behavior: "allow" | "deny";
  message?: string;
}

function askRunner(request: { tool_name: string; input: unknown }): Promise<ApprovalAnswer> {
  const socketPath = process.env.ROADMAP_APPROVAL_SOCKET;
  const deny = (message: string): ApprovalAnswer => ({ behavior: "deny", message });
  if (!socketPath) return Promise.resolve(deny("No operator available; the action was not run."));

  return new Promise((resolve) => {
    let buffer = "";
    const socket = net.connect(socketPath, () => socket.write(JSON.stringify(request) + "\n"));
    socket.on("data", (chunk) => {
      buffer += chunk;
      const newline = buffer.indexOf("\n");
      if (newline < 0) return;
      socket.end();
      try {
        resolve(JSON.parse(buffer.slice(0, newline)) as ApprovalAnswer);
      } catch {
        resolve(deny("Invalid answer from the runner; the action was not run."));
      }
    });
    socket.on("error", () => resolve(deny("No operator available; the action was not run.")));
    socket.on("close", () => resolve(deny("No operator answer; the action was not run.")));
  });
}

const send = (message: object): void => {
  process.stdout.write(JSON.stringify(message) + "\n");
};

async function handle(message: { id?: number | string; method?: string; params?: any }): Promise<void> {
  const { id, method, params } = message;
  if (id === undefined) return; // notifications
  switch (method) {
    case "initialize":
      return send({
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion: params?.protocolVersion ?? "2025-06-18",
          capabilities: { tools: {} },
          serverInfo: { name: "roadmap-runner", version: "1.0.0" },
        },
      });
    case "ping":
      return send({ jsonrpc: "2.0", id, result: {} });
    case "tools/list":
      return send({
        jsonrpc: "2.0",
        id,
        result: {
          tools: [
            {
              name: "approve",
              description: "Asks the roadmap runner operator to approve a tool use.",
              inputSchema: {
                type: "object",
                properties: {
                  tool_name: { type: "string" },
                  input: { type: "object" },
                  tool_use_id: { type: "string" },
                },
                required: ["tool_name", "input"],
              },
            },
          ],
        },
      });
    case "tools/call": {
      const args = params?.arguments ?? {};
      const answer = await askRunner({ tool_name: String(args.tool_name), input: args.input ?? {} });
      const decision =
        answer.behavior === "allow"
          ? { behavior: "allow", updatedInput: args.input ?? {} }
          : { behavior: "deny", message: answer.message ?? "Denied by the operator." };
      return send({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: JSON.stringify(decision) }] } });
    }
    default:
      return send({ jsonrpc: "2.0", id, error: { code: -32601, message: "Method not found: " + method } });
  }
}

if (import.meta.main) {
  readline.createInterface({ input: process.stdin }).on("line", (line) => {
    if (!line.trim()) return;
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      return;
    }
    void handle(message);
  });
}
