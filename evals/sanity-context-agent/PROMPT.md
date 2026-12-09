Implement `runSupportTurn` in `src/agent.ts` to answer a customer support conversation turn using this project's Sanity Context MCP endpoint and record the conversation in Sanity Agent Insights.

Environment variables (see `.env.example`) provide the Context MCP endpoint URL (`SANITY_CONTEXT_MCP_URL`), the Sanity organization ID (`SANITY_ORGANIZATION_ID`), the organization API token (`SANITY_ORGANIZATION_TOKEN`), and the endpoint name (`SANITY_CONTEXT_ENDPOINT_NAME`). Use the `model`, `threadId`, and `messages` passed into `runSupportTurn`, and keep `BASE_INSTRUCTIONS` in the model's instructions.

Preload the endpoint's initial context over HTTP into the model's instructions so the agent does not waste a tool call fetching it; if preloading fails, still let the model retrieve initial context and finish the turn. Support multi-step tool calls from the Context MCP endpoint before returning the final answer, close MCP connections when each turn ends (including on error), and isolate concurrent turns across threads.

Record every turn (including failed turns) in Sanity Agent Insights under `threadId`, tagged with the endpoint name, without breaking the turn if Insights recording fails. Keep changes in `src/` without modifying dependencies or `tsconfig.json`.
