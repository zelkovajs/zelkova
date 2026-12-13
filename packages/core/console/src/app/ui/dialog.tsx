import * as React from "react"
import { cn } from "../lib/utils.js"

// A modal dialog in the style of shadcn/ui. It uses the native `dialog` element, not
// the Radix dialog. The Radix dialog adds a `style` element to stop the page scroll,
// and the policy `default-src 'self'` of the console refuses an inline style element.

/**
 * A modal dialog that shows while it is in the page. Escape or `onClose` closes it.
 * The browser keeps the focus in the dialog and makes the rest of the page inert.
 */
function Dialog({
  className,
  onClose,
  children,
  ...props
}: Omit<React.ComponentProps<"dialog">, "open" | "onClose" | "onCancel"> & {
  onClose: () => void
}) {
  const ref = React.useRef<HTMLDialogElement>(null)
  React.useEffect(() => {
    const dialog = ref.current
    if (dialog === null) return
    const opener = document.activeElement
    if (!dialog.open) dialog.showModal()
    return () => {
      if (dialog.open) dialog.close()
      // React removes the dialog before this cleanup, so close() does not give the
      // focus back. If the focus went to the body, give it back to the opener.
      if (document.activeElement === document.body && opener instanceof HTMLElement && opener.isConnected) {
        opener.focus()
      }
    }
  }, [])

  return (
    <dialog
      ref={ref}
      data-slot="dialog"
      className={cn(
        "m-auto grid w-full max-w-[calc(100%-2rem)] gap-4 rounded-lg border bg-background p-6 text-foreground shadow-lg backdrop:bg-black/50 sm:max-w-lg",
        className
      )}
      onCancel={(event) => {
        // The page removes the dialog. The browser must not close it alone.
        event.preventDefault()
        onClose()
      }}
      {...props}
    >
      {children}
    </dialog>
  )
}

function DialogHeader({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      data-slot="dialog-header"
      className={cn("flex flex-col gap-2 text-left", className)}
      {...props}
    />
  )
}

function DialogFooter({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      data-slot="dialog-footer"
      className={cn("flex flex-col-reverse gap-2 sm:flex-row sm:justify-end", className)}
      {...props}
    />
  )
}

function DialogTitle({ className, ...props }: React.ComponentProps<"h2">) {
  return (
    <h2
      data-slot="dialog-title"
      className={cn("text-lg leading-none font-semibold", className)}
      {...props}
    />
  )
}

function DialogDescription({ className, ...props }: React.ComponentProps<"p">) {
  return (
    <p
      data-slot="dialog-description"
      className={cn("text-sm text-muted-foreground", className)}
      {...props}
    />
  )
}

export { Dialog, DialogDescription, DialogFooter, DialogHeader, DialogTitle }
