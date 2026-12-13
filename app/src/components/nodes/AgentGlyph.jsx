import React from 'react';
import { Box, Cpu, CreditCard, KeyRound, Server } from 'lucide-react';
import antigravity from '@lobehub/icons-static-svg/icons/antigravity-color.svg?url';
import claude from '@lobehub/icons-static-svg/icons/claude.svg?url';
import copilot from '@lobehub/icons-static-svg/icons/githubcopilot.svg?url';
import gemini from '@lobehub/icons-static-svg/icons/gemini-color.svg?url';
import openai from '@lobehub/icons-static-svg/icons/openai.svg?url';
import opencode from '@lobehub/icons-static-svg/icons/opencode.svg?url';
import qwen from '@lobehub/icons-static-svg/icons/qwen.svg?url';
import { inferModelVendor } from '../../domain/catalog.js';
import './AgentGlyph.css';

const AGENT_MARKS = {
  codex: { asset: openai },
  'claude-code': { asset: claude, color: 'var(--glyph-claude)' },
  antigravity: { asset: antigravity, multicolor: true },
  copilot: { asset: copilot, color: 'var(--glyph-copilot)' },
  opencode: { asset: opencode },
  qwen: { asset: qwen, color: 'var(--glyph-qwen)' },
};

const VENDOR_MARKS = {
  openai: AGENT_MARKS.codex,
  anthropic: AGENT_MARKS['claude-code'],
  google: { asset: gemini, multicolor: true },
  github: AGENT_MARKS.copilot,
};

export function AgentGlyph({ agentId, size = 15, className = '' }) {
  return <Glyph mark={AGENT_MARKS[agentId]} Icon={Cpu} size={size} className={className} />;
}

// A local model is drawn as a server, not as the agent that happens to run it.
export function ModelGlyph({ modelId, agentId, size = 24, catalog }) {
  const vendor = inferModelVendor(modelId, catalog);
  if (/^qwen/i.test(modelId)) return <Glyph mark={AGENT_MARKS.qwen} Icon={Box} size={size} />;
  if (vendor === 'local') return <Glyph mark={null} Icon={Server} size={size} />;
  return <Glyph mark={VENDOR_MARKS[vendor] || AGENT_MARKS[agentId]} Icon={Box} size={size} />;
}

export function VendorGlyph({ vendor, size = 18 }) {
  return <Glyph mark={VENDOR_MARKS[vendor]} Icon={vendor === 'local' ? Server : Box} size={size} />;
}

export function SourceGlyph({ source, size = 18 }) {
  const Icon = source.kind === 'local' ? Server : source.kind === 'api' ? KeyRound : CreditCard;
  return <Glyph mark={VENDOR_MARKS[source.vendor]} Icon={Icon} size={size} />;
}

function Glyph({ mark, Icon, size, className = '' }) {
  const style = { '--glyph-size': `${size}px` };
  if (mark?.color) style.color = mark.color;
  if (mark && !mark.multicolor) style.maskImage = `url("${mark.asset}")`;

  return (
    <span className={`agent-glyph${mark && !mark.multicolor ? ' is-mask' : ''} ${className}`} style={style} aria-hidden="true">
      {mark?.multicolor ? <img src={mark.asset} alt="" draggable={false} /> : !mark && <Icon size={size} strokeWidth={1.75} />}
    </span>
  );
}
