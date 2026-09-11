"""Переписывает downgrade() автосгенерированной миграции: только drop_table в обратном порядке (MySQL не позволяет
удалять индексы, используемые FK; drop_table удаляет их вместе с таблицей)."""
import re
import sys
from pathlib import Path

path = Path(sys.argv[1])
src = path.read_text()
tables = re.findall(r"op\.create_table\('([a-z_]+)'", src)
head, _sep, _tail = src.partition("def downgrade() -> None:")
body = "def downgrade() -> None:\n    # порядок обратный созданию; индексы удаляются вместе с таблицами\n" + "".join(f"    op.drop_table('{t}')\n" for t in reversed(tables))
path.write_text(head + body)
print(f"downgrade rewritten: {len(tables)} tables")
