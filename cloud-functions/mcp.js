import { handleApi, handleHook } from './_lib/app.js';
import { createInProcessApi, handleMcp } from './_lib/mcp.js';
import { createBlobStore } from './_lib/blob-store.js';
import { migrateState } from './_lib/state-schema.js';

export default async function onRequest(context) {
  const url = new URL(context.request.url);
  const token = context.env?.MCP_TOKEN || context.env?.HOOKROOM_MCP_TOKEN || process.env.MCP_TOKEN;
  const store = createBlobStore();
  let state = await store.read();
  if (state) {
    const migration = migrateState(state);
    if (migration.changed) {
      state = migration.state;
      await store.write(state);
    }
  }

  const internalSecret = state?.internalSecret ?? '';
  const api = createInProcessApi({
    origin: url.origin,
    internalSecret,
    dispatch: (request) => {
      const pathname = new URL(request.url).pathname;
      return pathname.startsWith('/hook/')
        ? handleHook(request, store)
        : handleApi(request, store);
    },
  });

  return handleMcp(context.request, {
    token,
    keys: state?.apiKeys ?? [],
    baseUrl: url.origin,
    internalSecret,
    api,
  });
}
