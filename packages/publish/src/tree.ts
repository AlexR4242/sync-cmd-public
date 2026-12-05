import { basename, noteTitle, relativeTo } from './paths.js';

export interface TreeNote {
  type: 'note';
  name: string;
  path: string;
}

export interface TreeFolder {
  type: 'folder';
  name: string;
  /** путь папки в хранилище */
  path: string;
  children: TreeNode[];
}

export type TreeNode = TreeNote | TreeFolder;

const collator = new Intl.Collator('ru', { numeric: true, sensitivity: 'base' });

function sortNodes(nodes: TreeNode[]): TreeNode[] {
  nodes.sort((a, b) => (a.type === b.type ? collator.compare(a.name, b.name) : a.type === 'folder' ? -1 : 1));
  for (const n of nodes) if (n.type === 'folder') sortNodes(n.children);
  return nodes;
}

/** Дерево видимых заметок папки публикации: сначала папки, потом заметки, по алфавиту. Пустых папок нет. */
export function buildTree(root: string, notes: readonly string[]): TreeNode[] {
  const top: TreeNode[] = [];
  const folders = new Map<string, TreeFolder>();
  const folderAt = (path: string): TreeNode[] => {
    if (path === root) return top;
    const existing = folders.get(path);
    if (existing) return existing.children;
    const parent = folderAt(path.slice(0, path.lastIndexOf('/')));
    const folder: TreeFolder = { type: 'folder', name: basename(path), path, children: [] };
    folders.set(path, folder);
    parent.push(folder);
    return folder.children;
  };
  for (const note of notes) {
    if (relativeTo(root, note) === null) continue;
    folderAt(note.slice(0, note.lastIndexOf('/'))).push({ type: 'note', name: noteTitle(note), path: note });
  }
  return sortNodes(top);
}

/** Главная папки: `index.md` в её корне, иначе заметка с именем папки там же; null — показать список. */
export function homeNote(root: string, notes: readonly string[]): string | null {
  const direct = notes.filter((n) => {
    const rel = relativeTo(root, n);
    return rel !== null && !rel.includes('/');
  });
  const byName = (name: string): string | null => direct.find((n) => basename(n).toLowerCase() === name.toLowerCase()) ?? null;
  return byName('index.md') ?? byName(`${basename(root)}.md`);
}
