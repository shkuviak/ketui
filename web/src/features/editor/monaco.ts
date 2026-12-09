/**
 * Local Monaco setup (no CDN): workers via Vite `?worker`, monaco-yaml for
 * schema validation, and KETUI themes. Only imported lazily by editor panes.
 */
import * as monaco from 'monaco-editor'
import { loader } from '@monaco-editor/react'
import { configureMonacoYaml, type JSONSchema, type SchemasSettings } from 'monaco-yaml'
import EditorWorker from 'monaco-editor/esm/vs/editor/editor.worker?worker'
import YamlWorker from './yaml.worker?worker'

declare global {
  interface Window {
    MonacoEnvironment?: monaco.Environment
  }
}

self.MonacoEnvironment = {
  getWorker(_workerId: string, label: string) {
    if (label === 'yaml') return new YamlWorker()
    return new EditorWorker()
  },
}

loader.config({ monaco })

const yaml = configureMonacoYaml(monaco, {
  enableSchemaRequest: false,
  validate: true,
  format: true,
  hover: true,
  completion: true,
  isKubernetes: true,
  schemas: [],
})

const schemas = new Map<string, SchemasSettings>()

/**
 * The schema's id must survive URI normalization unchanged: the YAML worker looks schemas up by
 * their normalized URI, and a percent-encoded id (`ketui%3A%2F%2F…`) normalizes to another
 * string, so the lookup missed and the worker tried to fetch it ("Unable to load schema …
 * No schema request service available"). Plain letters, digits, `.`, `-` and `_` only.
 */
export function schemaId(modelUri: string) {
  return `ketui://schema/${modelUri.replace(/[^A-Za-z0-9._-]+/g, '-')}.json`
}

/** Associates a JSON schema with one model URI (empty/invalid schema clears it). */
export function setModelSchema(modelUri: string, schemaJson: string) {
  let schema: JSONSchema | undefined
  if (schemaJson) {
    try {
      schema = JSON.parse(schemaJson) as JSONSchema
    } catch {
      schema = undefined
    }
  }
  if (schema) schemas.set(modelUri, { uri: schemaId(modelUri), fileMatch: [modelUri], schema })
  else schemas.delete(modelUri)
  void yaml.update({ schemas: [...schemas.values()] })
}

export function clearModelSchema(modelUri: string) {
  if (schemas.delete(modelUri)) void yaml.update({ schemas: [...schemas.values()] })
}

monaco.editor.defineTheme('ketui-light', {
  base: 'vs',
  inherit: true,
  rules: [
    { token: 'type', foreground: '4f46e5' },
    { token: 'string', foreground: '0f766e' },
    { token: 'number', foreground: 'b45309' },
    { token: 'keyword', foreground: '9333ea' },
    { token: 'comment', foreground: '9ca3af', fontStyle: 'italic' },
  ],
  colors: {
    'editor.background': '#fdfdfd',
    'editor.foreground': '#2a2b31',
    'editor.lineHighlightBackground': '#00000006',
    'editor.lineHighlightBorder': '#00000000',
    'editorLineNumber.foreground': '#b8bac2',
    'editorLineNumber.activeForeground': '#6b6e78',
    'editorIndentGuide.background1': '#00000010',
    'editorGutter.background': '#fdfdfd',
    'editor.selectionBackground': '#6366f126',
    'editorWidget.background': '#ffffff',
    'editorWidget.border': '#e3e4e8',
    'scrollbarSlider.background': '#00000014',
    'scrollbarSlider.hoverBackground': '#00000024',
    'diffEditor.insertedTextBackground': '#10b98122',
    'diffEditor.removedTextBackground': '#ef444422',
  },
})

monaco.editor.defineTheme('ketui-dark', {
  base: 'vs-dark',
  inherit: true,
  rules: [
    { token: 'type', foreground: 'a5b4fc' },
    { token: 'string', foreground: '6ee7b7' },
    { token: 'number', foreground: 'fbbf24' },
    { token: 'keyword', foreground: 'd8b4fe' },
    { token: 'comment', foreground: '6b7280', fontStyle: 'italic' },
  ],
  colors: {
    'editor.background': '#17181b',
    'editor.foreground': '#e8e9ed',
    'editor.lineHighlightBackground': '#ffffff07',
    'editor.lineHighlightBorder': '#00000000',
    'editorLineNumber.foreground': '#4b4d55',
    'editorLineNumber.activeForeground': '#9a9ca6',
    'editorIndentGuide.background1': '#ffffff10',
    'editorGutter.background': '#17181b',
    'editor.selectionBackground': '#818cf838',
    'editorWidget.background': '#1e1f23',
    'editorWidget.border': '#2e3036',
    'scrollbarSlider.background': '#ffffff14',
    'scrollbarSlider.hoverBackground': '#ffffff24',
    'diffEditor.insertedTextBackground': '#10b98126',
    'diffEditor.removedTextBackground': '#ef444426',
  },
})

export const editorOptions: monaco.editor.IStandaloneEditorConstructionOptions = {
  fontFamily: "'JetBrains Mono Variable', ui-monospace, Menlo, monospace",
  fontSize: 12.5,
  lineHeight: 19,
  minimap: { enabled: false },
  scrollBeyondLastLine: false,
  renderLineHighlight: 'line',
  tabSize: 2,
  insertSpaces: true,
  automaticLayout: true,
  padding: { top: 8, bottom: 8 },
  overviewRulerBorder: false,
  hideCursorInOverviewRuler: true,
  scrollbar: { verticalScrollbarSize: 8, horizontalScrollbarSize: 8, useShadows: false },
  guides: { indentation: true },
  folding: true,
  showFoldingControls: 'mouseover',
  lineNumbersMinChars: 3,
  glyphMargin: false,
  stickyScroll: { enabled: false },
  fixedOverflowWidgets: true,
}

export { monaco }
