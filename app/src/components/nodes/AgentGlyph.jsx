import React from 'react';
import { Terminal, Sparkles, Compass, Bot, Code2, Cpu } from 'lucide-react';
import { agentDotColor } from '../../domain/catalog.js';

const ICONS = {
  codex: Terminal,
  'claude-code': Sparkles,
  antigravity: Compass,
  copilot: Bot,
  opencode: Code2,
};

export function AgentGlyph({ agentId, size = 15, className = '' }) {
  const Icon = ICONS[agentId] || Cpu;
  return (
    <span className={`agent-glyph ${className}`} aria-hidden="true">
      <Icon size={size} strokeWidth={1.75} />
      <span className="agent-dot" style={{ backgroundColor: agentDotColor(agentId) }} />
    </span>
  );
}
