// opencode-aa-scores — TUI part
// Colored AA score badge in the prompt footer + a custom model picker
// (/aamodels) that renders scores traffic-light style:
//   green  >= GREEN_MIN   (good)
//   yellow >= YELLOW_MIN  (ok)
//   red    below          (not so good)
// The server part appends " [AA n]" to model names; this part parses it back
// out and re-renders it colored. Built-in /models picker stays plain text.

import { Plugin, usePlugin } from "@opencode/plugin/tui"
import { createMemo, createSignal, For, Show } from "solid-js"

const GREEN_MIN = 40
const YELLOW_MIN = 25
const GREEN = "#3fb950"
const YELLOW = "#d29922"
const RED = "#f85149"
const DIM = "#8b949e"
const TEXT = "#e6edf3"
const PAGE_SIZE_MAX = 18
const LABEL_MAX = 64
const SELECTED_BG = "#1d3a5f"

function scoreColor(score: number): string {
  if (score >= GREEN_MIN) return GREEN
  if (score >= YELLOW_MIN) return YELLOW
  return RED
}

const PROVIDER_PALETTE = [
  "#58a6ff", "#bc8cff", "#79c0ff", "#ffa657", "#7ee787",
  "#ff7b72", "#f778ba", "#e3b341", "#56d4dd", "#a5d6ff",
]

function providerColor(providerID: string): string {
  let h = 0
  for (let i = 0; i < providerID.length; i++) h = (h * 31 + providerID.charCodeAt(i)) | 0
  return PROVIDER_PALETTE[Math.abs(h) % PROVIDER_PALETTE.length]
}

function parseScore(name: unknown): number | undefined {
  const m = String(name ?? "").match(/\[AA (\d+)\]/)
  return m ? Number(m[1]) : undefined
}

function displayName(name: unknown): string {
  return String(name ?? "")
    .replace(/\s*\[AA \d+\]\s*$/, "")
    .trim()
}

type PickerModel = {
  id: string
  providerID: string
  baseName: string
  score?: number
}

// ---------------------------------------------------------------------------
// Footer badge: colored [AA n] for the currently selected model
// ---------------------------------------------------------------------------

function AAFooterBadge() {
  const context: any = usePlugin()
  const score = createMemo<number | undefined>(() => {
    const current: any = context.ui.model.current()
    if (!current) return undefined
    const fromName = parseScore(current.name)
    if (fromName != null) return fromName
    const location = context.location ?? context.data.location.default()
    const list: any[] = context.data.location.model.list(location) ?? []
    const norm = (s: unknown) => String(s ?? "").split("/").pop().split(":")[0].toLowerCase()
    const want = norm(current.id ?? current.modelID)
    const model =
      list.find(
        (m: any) =>
          m.providerID === current.providerID &&
          (norm(m.id ?? m.modelID) === want),
      ) ?? list.find((m: any) => norm(m.id ?? m.modelID) === want)
    return parseScore(model?.name)
  })
  return (
    <Show when={score() != null}>
      <text fg={scoreColor(score()!)} attributes={1}> [AA {score()}]</text>
    </Show>
  )
}

// ---------------------------------------------------------------------------
// Custom picker dialog
// ---------------------------------------------------------------------------

function PickerApp() {
  const context: any = usePlugin()
  // Fit the list inside the terminal: header + filter + footer + padding
  // take ~8 lines; the rest is rows.
  const termHeight = typeof context.renderer?.height === "number" ? context.renderer.height : 30
  const pageSize = Math.max(6, Math.min(PAGE_SIZE_MAX, termHeight - 10))
  const [query, setQuery] = createSignal("")
  const [sortMode, setSortMode] = createSignal<"provider" | "score">("provider")
  const [start, setStart] = createSignal(0)

  const loadAll = (): PickerModel[] => {
    const location = context.location ?? context.data.location.default()
    const list: any[] = context.data.location.model.list(location) ?? []
    return list
      .map((m: any) => ({
        id: String(m.id ?? m.modelID ?? ""),
        providerID: String(m.providerID ?? ""),
        baseName: displayName(m.name),
        score: parseScore(m.name),
      }))
      .filter((m: PickerModel) => m.id)
  }

  const applyView = (list: PickerModel[], q: string, mode: "provider" | "score") => {
    const needle = q.trim().toLowerCase()
    const view = needle
      ? list.filter((m) => `${m.providerID}/${m.id} ${m.baseName}`.toLowerCase().includes(needle))
      : [...list]
    if (mode === "score") {
      view.sort((a, b) => (b.score ?? -1) - (a.score ?? -1) || a.baseName.localeCompare(b.baseName))
    } else {
      view.sort((a, b) => a.providerID.localeCompare(b.providerID) || a.baseName.localeCompare(b.baseName))
    }
    return view
  }

  // Current model: preselect it on open and mark it in the list.
  const current: any = context.ui.model.current()
  const normSeg = (s: unknown) => String(s ?? "").split("/").pop().split(":")[0].toLowerCase()
  const currentKey = current ? `${current.providerID ?? ""}/${normSeg(current.id ?? current.modelID)}` : ""
  const isCurrent = (m: PickerModel) => !!currentKey && `${m.providerID}/${normSeg(m.id)}` === currentKey

  type ViewItem =
    | { kind: "model"; model: PickerModel }
    | { kind: "header"; provider: string; color: string; count: number }

  const buildView = (models: PickerModel[], grouped: boolean): ViewItem[] => {
    if (!grouped) return models.map((model) => ({ kind: "model" as const, model }))
    const items: ViewItem[] = []
    let lastProvider = ""
    let lastHeader: Extract<ViewItem, { kind: "header" }> | undefined
    for (const model of models) {
      if (model.providerID !== lastProvider) {
        lastProvider = model.providerID
        lastHeader = {
          kind: "header",
          provider: model.providerID || "(no provider)",
          color: providerColor(model.providerID),
          count: 0,
        }
        items.push(lastHeader)
      }
      if (lastHeader) lastHeader.count++
      items.push({ kind: "model", model })
    }
    return items
  }

  const initialModels = applyView(loadAll(), "", "provider")
  const initialFlat = buildView(initialModels, true)
  const initialIndex = Math.max(0, initialModels.findIndex(isCurrent))
  const [selected, setSelected] = createSignal(initialIndex)
  const initialFlatIndex = Math.max(
    0,
    initialFlat.findIndex((it) => it.kind === "model" && it.model === initialModels[initialIndex]),
  )
  if (initialFlatIndex >= pageSize) setStart(initialFlatIndex - pageSize + 1)

  const all = createMemo<PickerModel[]>(() => loadAll())
  const filtered = createMemo<PickerModel[]>(() => applyView(all(), query(), sortMode()))
  const flat = createMemo<ViewItem[]>(() => buildView(filtered(), sortMode() === "provider"))
  const visible = createMemo(() => flat().slice(start(), start() + pageSize))

  const adjustWindowToModel = (modelIndex: number) => {
    const items = flat()
    const fi = items.findIndex((it) => it.kind === "model" && filtered()[modelIndex] === it.model)
    if (fi < 0) return
    setStart((s) => {
      if (items.length <= pageSize) return 0
      if (fi < s) return fi
      if (fi >= s + pageSize) return fi - pageSize + 1
      return Math.min(s, Math.max(0, items.length - pageSize))
    })
  }

  const selectTo = (index: number) => {
    const len = filtered().length
    if (!len) return
    const clamped = Math.max(0, Math.min(len - 1, index))
    setSelected(clamped)
    adjustWindowToModel(clamped)
  }

  const move = (delta: number) => selectTo(selected() + delta)

  const resetView = () => {
    setSelected(0)
    setStart(0)
  }

  const typeChar = (ch: string) => {
    setQuery((q) => q + ch)
    resetView()
  }

  const cycleSort = () => {
    const before = filtered()[selected()]
    setSortMode((m) => (m === "score" ? "provider" : "score"))
    const idx = before
      ? filtered().findIndex((m) => m.id === before.id && m.providerID === before.providerID)
      : -1
    if (idx >= 0) selectTo(idx)
    else resetView()
  }

  const pick = async () => {
    const model = filtered()[selected()]
    if (!model) return
    try {
      const route: any = context.ui.router.current()
      const sessionID = route?.sessionID
      if (!sessionID) {
        context.ui.dialog.clear()
        context.ui.toast.show({
          message: "Open /aamodels inside a session to switch its model",
          variant: "info",
        })
        return
      }
      await context.client.session.switchModel({
        sessionID,
        model: { providerID: model.providerID, id: model.id },
      })
      context.ui.dialog.clear()
      context.ui.toast.show({ message: `Model: ${model.baseName}`, variant: "success" })
    } catch (e: any) {
      context.ui.toast.show({
        message: `Could not switch model: ${e?.message ?? String(e)}`,
        variant: "error",
      })
    }
  }

  context.keymap.layer(() => {
    const commands: any[] = [
      { id: "aa-picker.up", title: "Up", bind: "up", run: () => move(-1) },
      { id: "aa-picker.down", title: "Down", bind: "down", run: () => move(1) },
      { id: "aa-picker.enter", title: "Select model", bind: "enter", run: () => void pick() },
      { id: "aa-picker.return", title: "Select model", bind: "return", run: () => void pick() },
      { id: "aa-picker.escape", title: "Close", bind: "escape", run: () => context.ui.dialog.clear() },
      {
        id: "aa-picker.backspace",
        title: "Backspace",
        bind: "backspace",
        run: () => {
          setQuery((q) => q.slice(0, -1))
          resetView()
        },
      },
      { id: "aa-picker.sort", title: "Toggle sort", bind: "tab", run: () => cycleSort() },
    ]
    for (const ch of "abcdefghijklmnopqrstuvwxyz0123456789") {
      commands.push({
        id: `aa-picker.char.${ch}`,
        title: `Type ${ch}`,
        bind: ch,
        run: () => typeChar(ch),
      })
      const up = ch.toUpperCase()
      commands.push({
        id: `aa-picker.char.${up}`,
        title: `Type ${up}`,
        bind: up,
        run: () => typeChar(up),
      })
    }
    commands.push({ id: "aa-picker.space", title: "Space", bind: "space", run: () => typeChar(" ") })
    for (const ch of "-._/") {
      commands.push({
        id: `aa-picker.char.${ch}`,
        title: `Type ${ch}`,
        bind: ch,
        run: () => typeChar(ch),
      })
    }
    return { mode: "global", priority: 10, commands }
  })

  return (
    <box flexDirection="column" padding={1}>
      <box flexDirection="row">
        <text fg={GREEN}>AA Models</text>
        <text fg={DIM}> — type to filter · ↑↓ navigate · Enter select · Tab sort · Esc close</text>
      </box>
      <box height={1} />
      <box flexDirection="row">
        <text fg={DIM}>Filter: </text>
        <Show when={query()} fallback={<text fg={DIM}>type to search…</text>}>
          <text fg={TEXT}>{query()}</text>
        </Show>
        <text fg={GREEN}>▍</text>
      </box>
      <box height={1} />
      <For each={visible()}>
        {(item) => {
          if (item.kind === "header") {
            return (
              <box flexDirection="row">
                <text fg={item.color}>● </text>
                <text fg={item.color}>{item.provider}</text>
                <text fg={DIM}> ({item.count})</text>
              </box>
            )
          }
          const model = item.model
          const isSelected = () => filtered()[selected()] === model
          const grouped = () => sortMode() === "provider"
          const label =
            model.baseName.length > LABEL_MAX ? `${model.baseName.slice(0, LABEL_MAX - 1)}…` : model.baseName
          return (
            <box flexDirection="row" width="100%" backgroundColor={isSelected() ? SELECTED_BG : undefined}>
              <text fg={isSelected() ? GREEN : DIM}>
                {isSelected() ? "> " : "  "}
                {grouped() ? "  " : ""}
              </text>
              <text fg={isSelected() ? "#ffffff" : TEXT}>{label}</text>
              <Show when={model.score != null}>
                <text fg={scoreColor(model.score!)}> [AA {model.score}]</text>
              </Show>
              <Show when={isCurrent(model)}>
                <text fg={GREEN}> ●current</text>
              </Show>
              <text fg={providerColor(model.providerID)}>  {model.providerID}</text>
            </box>
          )
        }}
      </For>
      <Show when={filtered().length === 0}>
        <text fg={DIM}>No matching models</text>
      </Show>
      <box height={1} />
      <text fg={DIM}>
        {filtered().length ? `${selected() + 1}/${filtered().length} · ` : ""}
        sort: {sortMode() === "score" ? "Score ↓" : "Provider"} (Tab) · green ≥{GREEN_MIN} · yellow ≥{YELLOW_MIN} · red below
      </text>
    </box>
  )
}

// ---------------------------------------------------------------------------
// Plugin
// ---------------------------------------------------------------------------

async function openPicker(context: any) {
  try {
    const location = context.location ?? context.data.location.default()
    await context.data.location.model.sync(location)
  } catch {}
  context.ui.dialog.show(() => <PickerApp />, () => {})
  context.ui.dialog.set({ size: "xlarge", centered: true })
}

export default Plugin.define({
  id: "aa-scores.tui",
  setup(context: any) {
    context.keymap.layer(() => ({
      mode: "global",
      commands: [
        {
          id: "aa-scores.picker",
          title: "AA Models (colored scores)",
          group: "Models",
          palette: true,
          slash: { name: "aamodels" },
          run: () => void openPicker(context),
        },
      ],
    }))

    const unregisterPrompt: any = context.ui.slot({
      append: "prompt.footer.status",
      render: () => <AAFooterBadge />,
    })
    const unregisterHome: any = context.ui.slot({
      append: "home.footer.status",
      render: () => <AAFooterBadge />,
    })
    return () => {
      if (typeof unregisterPrompt === "function") unregisterPrompt()
      if (typeof unregisterHome === "function") unregisterHome()
    }
  },
})
