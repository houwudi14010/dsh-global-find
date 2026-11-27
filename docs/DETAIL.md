# Global Find

A find bar for the whole Harness window. Press `Ctrl+F` (macOS: `Cmd+F`) and type.

## What it searches

One pass over the live DOM, so a single query covers everything mounted right now:

- the conversation transcript, including tool cards, thinking rows and file diffs
- the sidebar session list, the right panel, the status strip
- every other main panel that is fully mounted in the DOM

Matches are painted with the CSS Custom Highlight API (`::highlight`), so no message
node is wrapped, split or mutated. Closing the bar removes the paint completely.

## Controls

| Control | Meaning |
|---|---|
| `Ctrl+F` / `Cmd+F` | open the bar (also works while the composer has focus) |
| `Enter` / `Shift+Enter` | next / previous match |
| `Esc` | close and return focus to where you were |
| `Aa` | case-sensitive matching |
| scope select | **Whole page (all tabs)** or **Conversation only** |

The counter reads `current / total`. The active match gets a solid fill, the rest a
translucent one, both derived from `--dsw-alias-brand-primary`.

## Known limits

- **Only mounted DOM is searchable.** A panel that has never been opened has no
  nodes yet; text that lives only in a session file on disk is out of reach.
- **Hidden tabs answer but cannot scroll.** A match inside a collapsed or
  unselected panel is counted and highlighted, and the bar says so; use
  *Back to conversation* (or select that panel) to bring it into view.
- **Conversation scope is heuristic.** It walks up from the composer to the nearest
  scrolling ancestor with substantial text. When that fails, the bar says so and
  falls back to the whole page instead of returning nothing.
- **Large transcripts are capped** at 1200 matches per query to keep typing
  responsive; the counter then reflects the cap.
- Searches inside form fields (textarea, input, select) and inside the find bar
  itself are skipped by design.
