import type http from "node:http";
import { createServerContext, handleRequest } from "../src/server/server.js";

let contextPromise: ReturnType<typeof createServerContext> | undefined;

function getContext(): ReturnType<typeof createServerContext> {
  // A failed start must not be cached for the lifetime of the instance.
  contextPromise ??= createServerContext().catch((error: unknown) => {
    contextPromise = undefined;
    throw error;
  });
  return contextPromise;
}

export default async function handler(
  req: http.IncomingMessage,
  res: http.ServerResponse,
): Promise<void> {
  const context = await getContext();
  await handleRequest(req, res, context);
}
