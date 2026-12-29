import type { CSSProperties, ReactNode } from 'react';
import {
  Activity, ArrowLeft, Bell, Box, Calendar, Check, ChevronDown, CircleCheck, CodeXml,
  Columns3, Copy, Database, Download, Ellipsis, ExternalLink, Eye, FileText, Flag,
  FlaskConical, Folder, GitBranch, House, Laptop, Layers, Leaf, List, MessageSquare,
  Paperclip, Pencil, Play, Plug, Plus, Search, Send, Settings, Shield, Sparkles,
  SquareCheck, ThumbsUp, Trash2, UserRound, UsersRound, Wallet, X,
} from 'lucide-react';
import './icon-tile.css';

export type WorkIconName =
  | 'home'
  | 'layers'
  | 'sparkle'
  | 'check-square'
  | 'calendar'
  | 'search'
  | 'bell'
  | 'code'
  | 'cube'
  | 'leaf'
  | 'gear'
  | 'user'
  | 'users'
  | 'chevron-down'
  | 'ellipsis'
  | 'board'
  | 'eye'
  | 'list'
  | 'plus'
  | 'check-circle'
  | 'check'
  | 'message'
  | 'activity'
  | 'database'
  | 'paperclip'
  | 'send'
  | 'play'
  | 'external'
  | 'shield'
  | 'laptop'
  | 'wallet'
  | 'pencil'
  | 'file-text'
  | 'flask'
  | 'thumb'
  | 'close'
  | 'branch'
  | 'folder'
  | 'flag'
  | 'download'
  | 'trash'
  | 'plug'
  | 'arrow-left'
  | 'copy';

const icons = {
  home: House, layers: Layers, sparkle: Sparkles, 'check-square': SquareCheck,
  calendar: Calendar, search: Search, bell: Bell, code: CodeXml, cube: Box,
  leaf: Leaf, gear: Settings, user: UserRound, users: UsersRound, 'chevron-down': ChevronDown,
  ellipsis: Ellipsis, board: Columns3, eye: Eye, list: List, plus: Plus,
  'check-circle': CircleCheck, check: Check, message: MessageSquare, activity: Activity,
  database: Database, paperclip: Paperclip, send: Send, play: Play, external: ExternalLink,
  shield: Shield, laptop: Laptop, wallet: Wallet, pencil: Pencil, 'file-text': FileText,
  flask: FlaskConical, thumb: ThumbsUp, close: X, branch: GitBranch, folder: Folder,
  flag: Flag, download: Download, trash: Trash2, plug: Plug, 'arrow-left': ArrowLeft, copy: Copy,
} satisfies Record<WorkIconName, typeof House>;

type IconProps = {
  name: WorkIconName;
  size?: number;
  strokeWidth?: number;
  className?: string;
  style?: CSSProperties;
};

// Controls provide their own accessible labels.
export function Icon({ name, size = 20, strokeWidth = 1.8, className, style }: IconProps) {
  const Glyph = icons[name];
  return <Glyph size={size} strokeWidth={strokeWidth} className={className} style={style} aria-hidden="true" focusable="false" />;
}

type IconTileProps = {
  name?: WorkIconName;
  children?: ReactNode;
  variant?: 'outline' | 'elevated' | 'soft' | 'solid' | 'frame';
  size?: 'xs' | 'sm' | 'default' | 'lg' | 'xl';
  radius?: 'default' | 'full';
  className?: string;
  style?: CSSProperties;
};

export function IconTile({ name, children, variant = 'outline', size = 'default', radius = 'default', className = '', style }: IconTileProps) {
  return (
    <span className={`reui-icon-tile ${className}`} data-variant={variant} data-size={size} data-radius={radius} style={style} aria-hidden="true">
      {children ?? (name && <Icon name={name} />)}
    </span>
  );
}

/** Blue rounded-square agent mark with the OFFICE-X crossing strokes. */
export function AgentMark({ size = 44, variant = 'x', className }: { size?: number; variant?: 'x' | 'assistant'; className?: string }) {
  return (
    <span className={`ox-mark ${className ?? ''}`} style={{ width: size, height: size }} aria-hidden="true">
      {variant === 'assistant' ? (
        <Icon name="sparkle" size={Math.round(size * 0.56)} strokeWidth={1.9} />
      ) : (
        <svg width={Math.round(size * 0.62)} height={Math.round(size * 0.62)} viewBox="0 0 32 32" fill="none" aria-hidden="true">
          <path d="M6.2 5.4 15.9 16 6.8 26.7" stroke="currentColor" strokeWidth="3.9" strokeLinecap="round" strokeLinejoin="round" />
          <path d="M25.8 5.4 16.1 16l9.1 10.7" stroke="currentColor" strokeWidth="3.9" strokeLinecap="round" strokeLinejoin="round" />
          <path d="M10.2 4.8 21.8 16 10.9 27.2M21.8 4.8 10.2 16l10.9 11.2" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      )}
    </span>
  );
}
