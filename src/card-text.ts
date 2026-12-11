import type { CardChild, CardElement } from 'chat'

function childText(child: CardChild): string[] {
  switch (child.type) {
    case 'text':
      return [child.content]
    case 'section':
      return child.children.flatMap(childText)
    case 'fields':
      return child.children.map((field) => `${field.label}: ${field.value}`)
    case 'link':
      return [`${child.label}: ${child.url}`]
    case 'image':
      return [child.alt ? `${child.alt}: ${child.url}` : child.url]
    case 'divider':
      return ['---']
    case 'actions':
      // A mailbox has no buttons that call back; a button that opens a link is kept as the link.
      return child.children.flatMap((action) => (action.type === 'link-button' ? [`${action.label}: ${action.url}`] : []))
    default:
      return []
  }
}

/** A card as plain text for an email: title, subtitle, then the text, fields and links. Tables, charts and inputs are left out. */
export function cardToText(card: CardElement): string {
  const lines = [card.title, card.subtitle, ...card.children.flatMap(childText)]
  return lines.filter((line): line is string => line !== undefined && line !== '').join('\n\n')
}
