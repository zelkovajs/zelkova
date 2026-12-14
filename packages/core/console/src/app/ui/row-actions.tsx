import * as React from "react"
import { EllipsisIcon } from "lucide-react"
import { DropdownMenu } from "radix-ui"
import { cn } from "../lib/utils.js"
import { Button } from "./button.js"

/** One action of a table row. */
interface RowAction {
  /** The visible text of the action. */
  label: string
  /** The accessible name of the action when it shows as a button. A menu item uses `label`. */
  ariaLabel?: string
  onSelect: () => void
  disabled?: boolean
  /** A dangerous action shows last in the menu, after a separator, in the destructive style. */
  destructive?: boolean
}

/**
 * The actions of a table row. Two or more actions show as one menu button with a menu.
 * One action shows as a button. No action shows nothing. A false entry is not an action,
 * so a page can write a permission rule in the list.
 *
 * The menu is not modal: a modal Radix menu adds a `style` element to stop the page
 * scroll, and the policy `default-src 'self'` of the console refuses it.
 */
function RowActions({
  label,
  actions,
}: {
  /** The accessible name of the menu button. It names the row. */
  label: string
  actions: readonly (RowAction | false | null | undefined)[]
}) {
  const items = actions.filter((action): action is RowAction => Boolean(action))
  const trigger = React.useRef<HTMLButtonElement>(null)
  // The selected action runs after the menu closes. The focus is then on the menu
  // button, so a dialog of the action gives the focus back to it, and an action that
  // moves the focus keeps that focus.
  const selected = React.useRef<RowAction | null>(null)

  const [action] = items
  if (action === undefined) return null
  if (items.length === 1) {
    return (
      <Button
        type="button"
        size="sm"
        variant={action.destructive === true ? "destructive" : "outline"}
        disabled={action.disabled}
        aria-label={action.ariaLabel}
        onClick={action.onSelect}
      >
        {action.label}
      </Button>
    )
  }

  const safe = items.filter((action) => action.destructive !== true)
  const dangerous = items.filter((action) => action.destructive === true)
  const item = (action: RowAction) => (
    <DropdownMenu.Item
      key={action.label}
      data-slot="dropdown-menu-item"
      data-variant={action.destructive === true ? "destructive" : "default"}
      disabled={action.disabled}
      className={cn(
        "relative flex cursor-default items-center gap-2 rounded-sm px-2 py-1.5 text-sm outline-hidden select-none focus:bg-accent focus:text-accent-foreground data-[disabled]:pointer-events-none data-[disabled]:opacity-50",
        "data-[variant=destructive]:text-destructive data-[variant=destructive]:focus:bg-destructive/10 data-[variant=destructive]:focus:text-destructive"
      )}
      onSelect={() => {
        selected.current = action
      }}
    >
      {action.label}
    </DropdownMenu.Item>
  )

  return (
    <DropdownMenu.Root modal={false}>
      <DropdownMenu.Trigger asChild>
        <Button ref={trigger} type="button" size="icon-sm" variant="outline" aria-label={label}>
          <EllipsisIcon aria-hidden="true" />
        </Button>
      </DropdownMenu.Trigger>
      <DropdownMenu.Portal>
        <DropdownMenu.Content
          data-slot="dropdown-menu-content"
          align="end"
          sideOffset={4}
          className="z-50 min-w-[8rem] overflow-hidden rounded-md border bg-popover p-1 text-popover-foreground shadow-md"
          onCloseAutoFocus={(event) => {
            const action = selected.current
            if (action === null) return
            selected.current = null
            event.preventDefault()
            trigger.current?.focus()
            action.onSelect()
          }}
        >
          {safe.map(item)}
          {safe.length > 0 && dangerous.length > 0 && (
            <DropdownMenu.Separator data-slot="dropdown-menu-separator" className="-mx-1 my-1 h-px bg-border" />
          )}
          {dangerous.map(item)}
        </DropdownMenu.Content>
      </DropdownMenu.Portal>
    </DropdownMenu.Root>
  )
}

export { RowActions, type RowAction }
