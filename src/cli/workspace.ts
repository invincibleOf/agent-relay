import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import YAML from "yaml";
import { z } from "zod";

/**
 * Modo workspace: una carpeta que agrupa varios componentes (cada uno su propio
 * repositorio git) y una carpeta de Jiras que nunca se sube a ningún repositorio.
 *
 *   Componentes/
 *   ├── .relay-workspace.yaml     ← marca la raíz del workspace
 *   ├── AGENTS.md                 ← reglas del flujo (fuera de los repos)
 *   ├── .agents/skills/speckit-*  ← Spec Kit (opcional, fuera de los repos)
 *   ├── .specify/                 ← plantillas y scripts de Spec Kit
 *   ├── jiras/
 *   │   ├── _componentes/icms.md  ← principios/constitución de cada componente
 *   │   └── CL_ID_SRCEI-12321/    ← jira.txt, adjuntos, meta.yaml, spec/plan/tasks
 *   ├── icms/   (repo git)
 *   └── iops/   (repo git)
 */
export const WORKSPACE_FILE = ".relay-workspace.yaml";
export const COMPONENTS_DIR = "_componentes";
const ACTIVE_FILE = ".activo";
const META_FILE = "meta.yaml";
const KNOWN_FILES = new Set(["jira.txt", META_FILE, "spec.md", "plan.md", "tasks.md", "research.md", "data-model.md", "quickstart.md"]);
const KNOWN_DIRS = new Set(["checklists", "contracts"]);

/** Claves de Jira: PROYECTO-123, CL_ID_SRCEI-12321… */
export const JIRA_KEY = /^[A-Za-z][A-Za-z0-9_]*-\d+$/;

const ComponentEntry = z
  .object({ path: z.string().optional(), description: z.string().optional() })
  .strict()
  .nullish();

const WorkspaceFile = z
  .object({
    jirasDir: z.string().default("jiras"),
    branchPrefix: z.string().default("feature/"),
    components: z.union([z.array(z.string()), z.record(z.string(), ComponentEntry)]).default([]),
  })
  .strict();

export interface Component {
  name: string;
  /** Ruta absoluta del componente. */
  dir: string;
  /** Ruta relativa a la raíz del workspace (con /). */
  rel: string;
  description?: string;
}

export interface Workspace {
  root: string;
  jirasDir: string;
  jirasRel: string;
  branchPrefix: string;
  components: Component[];
}

const toPosix = (p: string) => p.split(path.sep).join("/");

function inside(root: string, rel: string, what: string): string {
  const abs = path.resolve(root, rel);
  const r = path.relative(root, abs);
  if (!r || r.startsWith("..") || path.isAbsolute(r)) throw new Error(`${WORKSPACE_FILE}: ${what} "${rel}" debe estar dentro del workspace`);
  return abs;
}

/** Sube desde `start` buscando `.relay-workspace.yaml`. */
export function findWorkspaceRoot(start: string): string | undefined {
  let dir = path.resolve(start);
  for (;;) {
    if (existsSync(path.join(dir, WORKSPACE_FILE))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
}

export function loadWorkspace(root: string): Workspace {
  const file = path.join(root, WORKSPACE_FILE);
  let raw: unknown;
  try {
    raw = YAML.parse(readFileSync(file, "utf8")) ?? {};
  } catch (err) {
    throw new Error(`${WORKSPACE_FILE} no es YAML válido: ${(err as Error).message}`);
  }
  const parsed = WorkspaceFile.safeParse(raw);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `${i.path.join(".") || "(raíz)"}: ${i.message}`).join("; ");
    throw new Error(`${WORKSPACE_FILE} inválido: ${issues}`);
  }
  const cfg = parsed.data;
  const entries: Array<[string, { path?: string; description?: string } | null | undefined]> = Array.isArray(cfg.components)
    ? cfg.components.map((n) => [n, undefined])
    : Object.entries(cfg.components);
  const components = entries.map(([name, e]) => {
    if (!/^[A-Za-z0-9][\w.-]*$/.test(name)) throw new Error(`${WORKSPACE_FILE}: nombre de componente inválido "${name}"`);
    const dir = inside(root, e?.path ?? name, "el componente");
    return { name, dir, rel: toPosix(path.relative(root, dir)), description: e?.description };
  });
  const jirasDir = inside(root, cfg.jirasDir, "jirasDir");
  return { root, jirasDir, jirasRel: toPosix(path.relative(root, jirasDir)), branchPrefix: cfg.branchPrefix, components };
}

// ─── git ─────────────────────────────────────────────────────────────────────

function git(dir: string, args: string[]): string | undefined {
  const r = spawnSync("git", ["-C", dir, ...args], { encoding: "utf8", windowsHide: true });
  return r.status === 0 ? r.stdout.trim() : undefined;
}

export function isGitRepo(dir: string): boolean {
  return existsSync(path.join(dir, ".git"));
}

export function currentBranch(dir: string): string | undefined {
  return git(dir, ["rev-parse", "--abbrev-ref", "HEAD"]);
}

// ─── Jiras ───────────────────────────────────────────────────────────────────

export interface JiraMeta {
  key: string;
  /** Componentes que toca el Jira (vacío = aún no se sabe). */
  components: string[];
  branch: string;
  created: string;
  /** Commit y rama de cada componente al abrir el Jira: punto de partida para ver qué cambió después. */
  base: Record<string, { commit?: string; branch?: string }>;
}

export function validJiraKey(key: string): string {
  const k = key.trim();
  if (!JIRA_KEY.test(k)) throw new Error(`"${key}" no parece una clave de Jira (ejemplo: CL_ID_SRCEI-12321)`);
  return k.toUpperCase();
}

export function jiraDir(ws: Workspace, key: string): string {
  return path.join(ws.jirasDir, key);
}

export function listJiras(ws: Workspace): string[] {
  if (!existsSync(ws.jirasDir)) return [];
  return readdirSync(ws.jirasDir, { withFileTypes: true })
    .filter((e) => e.isDirectory() && JIRA_KEY.test(e.name))
    .map((e) => e.name)
    .sort((a, b) => statSync(path.join(ws.jirasDir, b)).mtimeMs - statSync(path.join(ws.jirasDir, a)).mtimeMs);
}

export function readMeta(ws: Workspace, key: string): JiraMeta | undefined {
  const file = path.join(jiraDir(ws, key), META_FILE);
  if (!existsSync(file)) return undefined;
  try {
    const m = (YAML.parse(readFileSync(file, "utf8")) ?? {}) as Partial<JiraMeta>;
    return {
      key,
      components: Array.isArray(m.components) ? m.components.map(String) : [],
      branch: typeof m.branch === "string" ? m.branch : `${ws.branchPrefix}${key}`,
      created: typeof m.created === "string" ? m.created : "",
      base: m.base && typeof m.base === "object" ? m.base : {},
    };
  } catch {
    return undefined;
  }
}

function writeMeta(ws: Workspace, meta: JiraMeta) {
  const header =
    "# Generado por agent-relay. Puedes editarlo: components lista los componentes que toca el Jira;\n" +
    "# base guarda el commit de cada componente al abrir el Jira (para ver qué cambió desde entonces).\n";
  writeFileSync(path.join(jiraDir(ws, meta.key), META_FILE), header + YAML.stringify(meta));
}

const JIRA_TEMPLATE = (key: string) => `# ${key}

Pega aquí la información del Jira: título, descripción, criterios de aceptación y comentarios relevantes.
Guarda en esta misma carpeta los adjuntos (imágenes, correos .eml/.msg, PDFs, logs…).
`;

/**
 * Crea (si no existe) o abre la carpeta del Jira. Al crearla registra el commit
 * actual de cada componente como base. `components` reemplaza la lista guardada.
 */
export function openJira(ws: Workspace, rawKey: string, components?: string[]): { key: string; created: boolean; meta: JiraMeta } {
  const key = validJiraKey(rawKey);
  const unknown = (components ?? []).filter((c) => !ws.components.some((x) => x.name === c));
  if (unknown.length) {
    const known = ws.components.map((c) => c.name).join(", ") || "(ninguno)";
    throw new Error(`componente desconocido: ${unknown.join(", ")}. Definidos en ${WORKSPACE_FILE}: ${known}`);
  }
  const dir = jiraDir(ws, key);
  const created = !existsSync(dir);
  mkdirSync(dir, { recursive: true });
  if (!existsSync(path.join(dir, "jira.txt"))) writeFileSync(path.join(dir, "jira.txt"), JIRA_TEMPLATE(key));

  let meta = readMeta(ws, key);
  if (!meta) {
    const base: JiraMeta["base"] = {};
    for (const c of ws.components) {
      if (!isGitRepo(c.dir)) continue;
      base[c.name] = { commit: git(c.dir, ["rev-parse", "--short=12", "HEAD"]), branch: currentBranch(c.dir) };
    }
    meta = { key, components: components ?? [], branch: `${ws.branchPrefix}${key}`, created: new Date().toISOString().slice(0, 10), base };
    writeMeta(ws, meta);
  } else if (components?.length) {
    meta.components = components;
    writeMeta(ws, meta);
  }
  return { key, created, meta };
}

/** Jira activo guardado en `jiras/.activo` (estado local, no se comparte). */
export function activeJira(ws: Workspace): string | undefined {
  const file = path.join(ws.jirasDir, ACTIVE_FILE);
  if (!existsSync(file)) return undefined;
  const key = readFileSync(file, "utf8").trim();
  return JIRA_KEY.test(key) && existsSync(jiraDir(ws, key)) ? key : undefined;
}

/**
 * Activa un Jira. Si el workspace usa Spec Kit, apunta `.specify/feature.json`
 * a la carpeta del Jira para que /speckit-plan, /speckit-tasks… trabajen ahí.
 */
export function setActiveJira(ws: Workspace, key: string | undefined) {
  const file = path.join(ws.jirasDir, ACTIVE_FILE);
  if (!key) {
    rmSync(file, { force: true });
    return;
  }
  mkdirSync(ws.jirasDir, { recursive: true });
  writeFileSync(file, `${key}\n`);
  if (hasSpecKit(ws.root)) {
    writeFileSync(
      path.join(ws.root, ".specify", "feature.json"),
      `${JSON.stringify({ feature_directory: `${ws.jirasRel}/${key}` }, null, 2)}\n`,
    );
  }
}

export function hasSpecKit(root: string): boolean {
  return existsSync(path.join(root, ".specify", "scripts")) || existsSync(path.join(root, ".specify", "templates"));
}

export type JiraStage = "análisis" | "especificación" | "plan" | "tareas" | "implementación" | "completo";

export interface ComponentState {
  name: string;
  rel: string;
  /** Rama actual del repo. */
  branch?: string;
  onJiraBranch: boolean;
  jiraBranchExists: boolean;
  /** Commits nuevos en la rama actual desde el commit base (cambios del equipo o propios). */
  commitsSinceBase?: number;
  base?: string;
}

export interface JiraStatus {
  key: string;
  dir: string;
  rel: string;
  meta: JiraMeta;
  hasInfo: boolean;
  docs: string[];
  attachments: string[];
  tasks: { done: number; total: number };
  stage: JiraStage;
  components: ComponentState[];
}

export function countTasks(markdown: string): { done: number; total: number } {
  let done = 0;
  let total = 0;
  for (const m of markdown.matchAll(/^\s*[-*]\s+\[( |x|X)\]/gm)) {
    total++;
    if (m[1] !== " ") done++;
  }
  return { done, total };
}

export function jiraStatus(ws: Workspace, key: string): JiraStatus {
  const dir = jiraDir(ws, key);
  const meta = readMeta(ws, key) ?? { key, components: [], branch: `${ws.branchPrefix}${key}`, created: "", base: {} };
  const entries = existsSync(dir) ? readdirSync(dir, { withFileTypes: true }) : [];
  const docs = entries.filter((e) => e.isFile() && KNOWN_FILES.has(e.name) && e.name !== META_FILE).map((e) => e.name);
  const attachments = entries
    .filter((e) => !e.name.startsWith(".") && !KNOWN_FILES.has(e.name) && !(e.isDirectory() && KNOWN_DIRS.has(e.name)))
    .map((e) => (e.isDirectory() ? `${e.name}/` : e.name));
  const jiraTxt = path.join(dir, "jira.txt");
  const hasInfo = existsSync(jiraTxt) && readFileSync(jiraTxt, "utf8").trim() !== JIRA_TEMPLATE(key).trim();
  const tasks = existsSync(path.join(dir, "tasks.md")) ? countTasks(readFileSync(path.join(dir, "tasks.md"), "utf8")) : { done: 0, total: 0 };

  let stage: JiraStage = "análisis";
  if (docs.includes("spec.md")) stage = "especificación";
  if (docs.includes("plan.md")) stage = "plan";
  if (docs.includes("tasks.md")) stage = "tareas";
  if (tasks.done > 0) stage = "implementación";
  if (tasks.total > 0 && tasks.done === tasks.total) stage = "completo";

  const names = meta.components.length ? meta.components : [];
  const components = names
    .map((n) => ws.components.find((c) => c.name === n))
    .filter((c): c is Component => Boolean(c))
    .map((c) => {
      const state: ComponentState = { name: c.name, rel: c.rel, onJiraBranch: false, jiraBranchExists: false };
      if (!isGitRepo(c.dir)) return state;
      state.branch = currentBranch(c.dir);
      state.onJiraBranch = state.branch === meta.branch;
      state.jiraBranchExists = git(c.dir, ["rev-parse", "--verify", "--quiet", `refs/heads/${meta.branch}`]) !== undefined;
      const base = meta.base[c.name]?.commit;
      if (base) {
        state.base = base;
        const n = git(c.dir, ["rev-list", "--count", `${base}..HEAD`]);
        if (n !== undefined) state.commitsSinceBase = Number(n);
      }
      return state;
    });

  return { key, dir, rel: toPosix(path.relative(ws.root, dir)), meta, hasInfo, docs, attachments, tasks, stage, components };
}

/** Línea corta para el banner y /status. */
export function jiraSummary(s: JiraStatus): string {
  const parts: string[] = [s.stage];
  if (s.tasks.total) parts.push(`tareas ${s.tasks.done}/${s.tasks.total}`);
  if (s.meta.components.length) parts.push(s.meta.components.join(", "));
  return parts.join(" · ");
}

/**
 * Contexto que se antepone al primer mensaje tras activar el Jira (o tras /new),
 * para que el agente sepa dónde está todo sin tener que preguntarlo.
 */
export function jiraContext(ws: Workspace, s: JiraStatus): string {
  const lines = [`[agent-relay · Jira activo ${s.key}]`];
  lines.push(`- Carpeta del Jira: ${s.rel}/ (fuera de los repositorios de los componentes; nunca la copies ni la subas a ellos).`);
  const info = s.hasInfo ? `${s.rel}/jira.txt` : `${s.rel}/jira.txt (aún sin completar)`;
  lines.push(
    `- Información del Jira: ${info}${s.attachments.length ? `; adjuntos: ${s.attachments.join(", ")}` : ""}. Léela antes de analizar (las imágenes con la herramienta read).`,
  );
  if (s.components.length) {
    const comps = s.components.map((c) => {
      const extra = [
        c.onJiraBranch ? `en ${s.meta.branch}` : `rama actual ${c.branch ?? "?"}${c.jiraBranchExists ? `, existe ${s.meta.branch}` : ""}`,
        c.base ? `base ${c.base}${c.commitsSinceBase ? `, ${c.commitsSinceBase} commit(s) nuevos desde la base` : ""}` : undefined,
      ].filter(Boolean);
      return `${c.rel} (${extra.join("; ")})`;
    });
    lines.push(`- Componentes afectados: ${comps.join(" · ")}. Rama del Jira: ${s.meta.branch}.`);
  } else {
    const all = ws.components.map((c) => c.name).join(", ");
    lines.push(
      `- Componentes afectados: sin definir. Determínalos al analizar (${all ? `opciones: ${all}` : "revisa el workspace"}) y actualiza \`components\` en ${s.rel}/meta.yaml.`,
    );
  }
  lines.push(`- Principios de cada componente: ${ws.jirasRel}/${COMPONENTS_DIR}/<componente>.md (léelos para los componentes afectados).`);
  if (hasSpecKit(ws.root)) {
    lines.push(
      `- Spec Kit: SPECIFY_FEATURE_DIRECTORY=${s.rel}. spec.md, plan.md, tasks.md y checklists van en esa carpeta, nunca en specs/. .specify/feature.json ya apunta ahí.`,
    );
  }
  lines.push(`- Estado: ${jiraSummary(s)}${s.docs.length ? ` (documentos: ${s.docs.join(", ")})` : ""}.`);
  lines.push(
    "- El código es la fuente de verdad: el equipo cambia los componentes sin specs. Antes de planear o implementar revisa el código actual y lo que cambió desde la base (git log <base>..HEAD) y ajusta spec/plan si ya no coinciden.",
  );
  return lines.join("\n");
}

/** Crea o cambia a la rama del Jira en cada componente afectado (git checkout [-b]). */
export function checkoutJiraBranch(ws: Workspace, key: string): Array<{ component: string; ok: boolean; message: string }> {
  const s = jiraStatus(ws, key);
  if (!s.components.length) throw new Error(`el Jira no tiene componentes; usa /jira ${key} <componente,…>`);
  return s.components.map((c) => {
    const dir = path.join(ws.root, c.rel);
    if (!isGitRepo(dir)) return { component: c.name, ok: false, message: "no es un repositorio git" };
    if (c.onJiraBranch) return { component: c.name, ok: true, message: `ya está en ${s.meta.branch}` };
    const args = c.jiraBranchExists ? ["checkout", s.meta.branch] : ["checkout", "-b", s.meta.branch];
    const r = spawnSync("git", ["-C", dir, ...args], { encoding: "utf8", windowsHide: true });
    if (r.status !== 0) return { component: c.name, ok: false, message: (r.stderr || r.stdout).trim().split("\n")[0] };
    return { component: c.name, ok: true, message: `${c.jiraBranchExists ? "cambiado a" : "creada"} ${s.meta.branch}` };
  });
}

// ─── relay workspace init ────────────────────────────────────────────────────

export const WORKSPACE_AGENTS = (jirasRel: string) => `# Workspace de componentes

Esta carpeta agrupa varios componentes (cada uno es su propio repositorio git) y la carpeta \`${jirasRel}/\`,
que es de uso personal y **nunca** se sube a los repositorios de los componentes. Tampoco se suben
\`AGENTS.md\`, \`.agents/\`, \`.specify/\` ni \`.relay-workspace.yaml\` de esta carpeta raíz.

## Flujo por Jira

1. Cada Jira tiene su carpeta \`${jirasRel}/<CLAVE>/\` con \`jira.txt\` (descripción, criterios, comentarios) y
   adjuntos (imágenes, correos, PDFs). Léelos completos antes de analizar.
2. \`meta.yaml\` indica los componentes que toca el Jira, la rama (\`feature/<CLAVE>\`) y el commit base
   de cada componente cuando se abrió el Jira.
3. Especificación, plan y tareas (Spec Kit) se guardan en la carpeta del Jira, nunca en \`specs/\` ni dentro
   de un componente.
4. La implementación ocurre en cada componente afectado, en la rama del Jira.

## Reglas

- El código es la fuente de verdad. Otros miembros del equipo cambian los componentes sin specs: antes de
  planear o implementar revisa el código actual y \`git -C <componente> log --oneline <base>..HEAD\`.
  Si algo de la spec o el plan ya no coincide, señálalo y propón ajustarlo.
- Los principios de cada componente están en \`${jirasRel}/${COMPONENTS_DIR}/<componente>.md\`; respétalos y,
  si el componente tiene su propio \`AGENTS.md\`, también.
- No copies nada de \`${jirasRel}/\`, \`.specify/\` ni \`.agents/\` dentro de un componente ni lo menciones en
  commits o en el código.
- Las ramas siguen el formato \`feature/<CLAVE>\` (por ejemplo \`feature/CL_ID_SRCEI-12321\`).
`;

export const COMPONENT_TEMPLATE = (name: string) => `# ${name}

<!-- Principios del componente para el agente (equivale a una constitución de Spec Kit por componente).
     Complétalo o pídele al agente: "analiza ${name} y completa ${COMPONENTS_DIR}/${name}.md". -->

## Propósito

## Stack y cómo se compila / prueba

## Arquitectura y módulos principales

## Reglas que no se negocian

## Cosas a evitar
`;

export interface InitResult {
  created: string[];
  existing: string[];
  components: string[];
}

/** Detecta subcarpetas que son repositorios git (componentes candidatos). */
export function detectComponents(root: string, jirasRel = "jiras"): string[] {
  return readdirSync(root, { withFileTypes: true })
    .filter((e) => e.isDirectory() && !e.name.startsWith(".") && e.name !== jirasRel && isGitRepo(path.join(root, e.name)))
    .map((e) => e.name)
    .sort();
}

/**
 * Prepara un workspace: `.relay-workspace.yaml`, `AGENTS.md` raíz, carpeta de Jiras
 * y una plantilla de principios por componente. No toca los repositorios.
 */
export function initWorkspace(root: string, components?: string[]): InitResult {
  const created: string[] = [];
  const existing: string[] = [];
  const touch = (rel: string, content: string) => {
    const abs = path.join(root, rel);
    if (existsSync(abs)) return void existing.push(rel);
    mkdirSync(path.dirname(abs), { recursive: true });
    writeFileSync(abs, content);
    created.push(rel);
  };

  if (isGitRepo(root)) throw new Error(`${root} es un repositorio git; el workspace debe ser la carpeta que contiene los componentes`);
  const wsFile = path.join(root, WORKSPACE_FILE);
  let names = components?.length ? components : undefined;
  if (existsSync(wsFile)) {
    existing.push(WORKSPACE_FILE);
    names ??= loadWorkspace(root).components.map((c) => c.name);
  } else {
    names ??= detectComponents(root);
    const body = {
      jirasDir: "jiras",
      branchPrefix: "feature/",
      components: Object.fromEntries(names.map((n) => [n, { description: "" }])),
    };
    writeFileSync(
      wsFile,
      "# Workspace de agent-relay: la raíz del proyecto para el agente es esta carpeta.\n" +
        "# components: carpetas (repos git) que forman el workspace; path es opcional si coincide con el nombre.\n" +
        YAML.stringify(body),
    );
    created.push(WORKSPACE_FILE);
  }
  const ws = loadWorkspace(root);
  touch("AGENTS.md", WORKSPACE_AGENTS(ws.jirasRel));
  for (const c of ws.components) touch(`${ws.jirasRel}/${COMPONENTS_DIR}/${c.name}.md`, COMPONENT_TEMPLATE(c.name));
  if (!existsSync(ws.jirasDir)) mkdirSync(ws.jirasDir, { recursive: true });
  return { created, existing, components: ws.components.map((c) => c.name) };
}

/** Comando de Spec Kit para inicializarlo en el workspace (skills en .agents/skills, scripts en Python). */
export const SPECKIT_INIT_ARGS = ["init", "--here", "--force", "--non-interactive", "--integration", "codex", "--script", "py", "--ignore-agent-tools"];
export const SPECKIT_INSTALL_HINT = "uv tool install specify-cli --from git+https://github.com/github/spec-kit.git";

export function specifyVersion(): string | undefined {
  const r = spawnSync("specify", ["--version"], { encoding: "utf8", windowsHide: true, shell: process.platform === "win32" });
  if (r.status !== 0) return undefined;
  return /\d+\.\d+\.\d+\S*/.exec(r.stdout)?.[0] ?? "instalado";
}
