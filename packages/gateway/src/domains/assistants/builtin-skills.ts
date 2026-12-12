import path from 'node:path';
import {
  readYuriGuiSkillDefinition,
  readYuriSkillDefinition,
  type CustomizationSkill,
} from '../gui-customization/session-skill.ts';
import type { ContactToolDefinition } from './harness-types.ts';

export async function createAssistantYuriSkillTool(binding: CustomizationSkill | string, hasBash: boolean): Promise<ContactToolDefinition> {
  const [opsSkill, guiSkill] = await Promise.all([
    readYuriSkillDefinition(),
    readYuriGuiSkillDefinition(),
  ]);
  const { file, projectsCommand, remoteCommand } = typeof binding === 'string' ? { file: binding } : binding;
  const opsBase = path.dirname(file || opsSkill.path);
  const guiBase = path.dirname(guiSkill.path);
  const runtime = [
    hasBash && projectsCommand ? `Bound project helper (bash): ${projectsCommand}` : '',
    hasBash && remoteCommand ? `Bound local desktop helper (bash): ${remoteCommand}` : '',
  ].filter(Boolean);
  return {
    name: 'skill',
    description: `Load a skill by ID before following its workflow. Available skills: ${opsSkill.id} — ${opsSkill.description}; ${guiSkill.id} — ${guiSkill.description}`,
    parameters: {
      type: 'object',
      properties: { id: { type: 'string', enum: [opsSkill.id, guiSkill.id] } },
      required: ['id'],
      additionalProperties: false,
    },
    async execute(_callId, { id }) {
      if (id === opsSkill.id) {
        return {
          content: [{ type: 'text', text: [
            `<skill_content name="${opsSkill.name}">\n${opsSkill.content}\n\nBase directory: ${JSON.stringify(opsBase)}\n</skill_content>`,
            ...runtime,
          ].join('\n\n') }],
          details: { id },
        };
      }
      if (id === guiSkill.id) {
        return {
          content: [{ type: 'text', text: `<skill_content name="${guiSkill.name}">\n${guiSkill.content}\n\nBase directory: ${JSON.stringify(guiBase)}\n</skill_content>` }],
          details: { id },
        };
      }
      return { isError: true, content: [{ type: 'text', text: 'Skill not found.' }] };
    },
  };
}

export function formatAssistantBuiltinSkillsPrompt(tools: ReadonlyArray<{ readonly name: string }>): string {
  const names = new Set(tools.map((tool) => tool.name));
  return [
    names.has('skill') ? 'For Yuri operations covered by the available skill in the skill tool, load it by ID before using the operation tools. Loading instructions does not grant permissions.' : '',
    names.has('read_opencode_skill') ? '- opencode: For OpenCode itself: configuration, agents, skills, tools, permissions, MCP, providers, plugins, CLI, SDK/API and troubleshooting. Load load_tools({"domain":"opencode.catalog"}), then read_opencode_skill({"id":"opencode"}); continue with nextOffset when partial. Use the current connected catalog, not a copied skill body or a virtual built-in file path.' : '',
    names.has('read_opencode_skill') ? 'For an already authorized remote project, use list_projects and preserve its complete target on session/catalog operations and resource cards. Read the target machine skill through read_opencode_skill with target and directory; do not read a remote path through this Hub\'s local pi read/bash. Existing remote authorization permits task access, not SSH setup, credential changes, configuration sync or new pairing.' : '',
  ].filter(Boolean).join('\n');
}
