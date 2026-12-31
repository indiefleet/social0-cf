import { CodeBlock } from "./ui";

export function AgentSnippets({ instanceUrl, apiKey }: { instanceUrl: string; apiKey?: string }) {
  const key = apiKey ?? "<your API key>";
  return (
    <div className="flex flex-col gap-3">
      <CodeBlock
        label="Claude Code (MCP)"
        text={`claude mcp add social0 -e SOCIAL0_API_URL=${instanceUrl} -e SOCIAL0_API_KEY=${key} -- npx -y @social0/mcp`}
      />
      <CodeBlock label="Social0 CLI" text={`npm i -g social0\nsocial0 config set apiUrl ${instanceUrl}\nsocial0 login`} />
    </div>
  );
}
