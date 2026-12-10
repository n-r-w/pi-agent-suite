# Terms

- **Discovery section:** A Pi system prompt section that tells the model about available tool namespaces or MCP servers. This migration concerns `codemode` and `mcp_servers`.
- **Package section:** Suite's `agent_suite` system prompt section, which stores its rendered custom prompt.
- **Presentation:** The system message history that `PromptComposition.present()` sends toward a provider request after projecting Suite's custom prompt.
