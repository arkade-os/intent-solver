import type { SqlDriver } from '@arkade-os/solver-db/driver.js'

const DIAGRAMS = [
  {
    title: 'A swap and what moved',
    note: 'The state of a swap is not a column: it is the outcome, or else what the two legs say together.',
    tables: ['swap', 'swap_leg', 'attempt', 'leg_output', 'swap_history'],
  },
  {
    title: 'The terms of a leg',
    note: 'One table for each kind of contract. A leg has a row in the one its contract names.',
    tables: ['swap_leg', 'leg_vhtlc', 'leg_hold_invoice', 'leg_invoice_payment', 'leg_onchain_htlc', 'leg_asset_swap'],
  },
  {
    title: 'The ledger',
    note: 'An entry moves one amount between two accounts of the same asset, and is never edited.',
    tables: ['ledger_entry', 'account'],
  },
  {
    title: 'Markets',
    note: 'What is for sale, and the price and limits each way.',
    tables: ['asset', 'market', 'market_side'],
  },
]

interface Column {
  readonly name: string
  readonly type: string
  readonly notnull: number
  readonly pk: number
}

interface ForeignKey {
  readonly id: number
  readonly table: string
  readonly from: string
}

const markOf = (column: Column, isForeign: boolean): string => {
  const keys = [column.pk > 0 ? 'PK' : null, isForeign ? 'FK' : null].filter((key) => key !== null).join(', ')
  const optional = column.notnull === 0 && column.pk === 0 ? '"optional"' : ''
  return [keys, optional].filter((part) => part !== '').join(' ')
}

export const drawSchema = async (db: SqlDriver): Promise<string> => {
  const tables = await db.all<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table'")
  const drawn = DIAGRAMS.flatMap((diagram) => diagram.tables)
  const missing = tables.map(({ name }) => name).filter((name) => name !== 'schema_migration' && !drawn.includes(name))
  if (missing.length > 0) {
    throw new Error(`tables in no diagram: ${missing.join(', ')}`)
  }

  const sections: string[] = []
  for (const { title, note, tables: names } of DIAGRAMS) {
    const lines: string[] = []
    for (const name of names) {
      const columns = await db.all<Column>(`PRAGMA table_info(${name})`)
      const foreignKeys = await db.all<ForeignKey>(`PRAGMA foreign_key_list(${name})`)
      const foreign = new Set(foreignKeys.map(({ from }) => from))

      lines.push(`  ${name} {`)
      lines.push(...columns.map((c) => `    ${c.type} ${c.name} ${markOf(c, foreign.has(c.name))}`.trimEnd()))
      lines.push('  }')

      const parents = new Map(foreignKeys.map(({ id, table, from }) => [id, { table, from }]))
      for (const { table, from } of parents.values()) {
        if (names.includes(table)) {
          lines.push(`  ${table} ||--o{ ${name} : ${from}`)
        }
      }
    }
    sections.push(`## ${title}\n\n${note}\n\n\`\`\`mermaid\nerDiagram\n${lines.join('\n')}\n\`\`\``)
  }
  return `# The database\n\nDrawn from the migrations by \`schema.test.ts\`; not edited by hand.\n\n${sections.join('\n\n')}\n`
}
