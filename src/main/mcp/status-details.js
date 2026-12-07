'use strict';

const { SERVER_INFO: kbInfo } = require('./kb-mcp');
const { SERVER_INFO: uiInfo } = require('./workspace-ui-mcp');

function statusDetails(server, options) {
  const bundled = server.name === kbInfo.name && options.kbServer ? kbInfo
    : server.name === uiInfo.name && options.uiServer ? uiInfo : null;
  const info = server.serverInfo;
  const tools = server.tools;
  const entries = Array.isArray(tools) ? tools.map((tool) => [tool?.name, tool])
    : tools && typeof tools === 'object' ? Object.entries(tools) : null;
  const toolDetails = entries?.flatMap(([key, tool]) => {
    const name = tool?.name || key;
    return name ? [{
      name,
      title: tool?.title || tool?.annotations?.title,
      description: tool?.description,
      inputSchema: tool?.inputSchema,
      outputSchema: tool?.outputSchema,
      annotations: tool?.annotations,
    }] : [];
  });
  return {
    title: info?.title || bundled?.title || null,
    description: info?.description || server.description || bundled?.description || null,
    version: info?.version || bundled?.version || null,
    toolDetails: server.toolsError ? null : toolDetails ?? null,
  };
}

module.exports = { statusDetails };
