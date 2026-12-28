import { createServer } from "node:http";
import type { AddressInfo } from "node:net";

export interface Received {
  body: string;
  headers: Headers;
  type: string;
  path: string;
}

/** A tiny web server that keeps every webhook it is sent, like our own webhook address would. */
export async function openInbox(): Promise<{
  url: string;
  messages: Received[];
  answer: { status: number };
  last(type: string): Received;
  close(): Promise<void>;
}> {
  const messages: Received[] = [];
  const answer = { status: 200 };
  const server = createServer((req, res) => {
    let body = "";
    req.setEncoding("utf8");
    req.on("data", (chunk: string) => {
      body += chunk;
    });
    req.on("end", () => {
      const headers = new Headers();
      for (const [k, v] of Object.entries(req.headers)) if (typeof v === "string") headers.set(k, v);
      const message = JSON.parse(body) as { type?: string; event?: string };
      messages.push({ body, headers, type: message.type ?? message.event ?? "", path: req.url ?? "" });
      res.statusCode = answer.status;
      res.end("ok");
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/webhook`,
    messages,
    answer,
    last(type) {
      const found = messages.findLast((m) => m.type === type);
      if (!found) throw new Error(`No ${type} arrived. Got: ${messages.map((m) => m.type).join(", ")}`);
      return found;
    },
    close: () =>
      new Promise((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}

export async function collect<T>(items: AsyncIterable<T>): Promise<T[]> {
  const all: T[] = [];
  for await (const item of items) all.push(item);
  return all;
}

/** Accepts connections and never answers. */
export async function openSilentServer(): Promise<{ url: string; close(): Promise<void> }> {
  const server = createServer(() => {});
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    close: () =>
      new Promise((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}
