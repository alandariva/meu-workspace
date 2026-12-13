export function isMarkdownFile(path: string): boolean;
export function folderOf(path: string): string;
export function splitFrontmatter(text: string): { fields: [string, string][]; body: string };
export function slugify(text: string): string;
export const HEADING_PREFIX: string;
export function rehypeHeadingIds(): (tree: any) => void;
export function isRemotePath(p: string): boolean;
export function localTarget(href: string): { path: string; line: number | null } | null;
