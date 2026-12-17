"""Who the `Assignee` role applies to on a record (Issue #1521).

Two field names mark the users a record is assigned to:

- `assignee_id`: a single foreign key column to `user` (the original form).
- `assignees`: a to-many relation to `user` -- an implicit many-to-many
  (`assignees user[] @relation("X")` on the model, `... <model>[] @relation("X")`
  on `user`), or a one-to-many whose foreign key sits on `user`
  (`assignees user[] @relation("X")` on the model,
  `<rel> <model>? @relation("X", fields: [<fk>], references: [id])` on `user`).

A user matched by either field gets the permissions of the `Assignee` role on
that record. Both are decided by the Prisma model, so every view of the model
(a proxy view included) uses the same assignees.

`assignees` is read from the Prisma model, not from the JSON schema: the
permission does not depend on whether the entity's screens show the field.
"""
from __future__ import annotations

from dataclasses import dataclass

ASSIGNEES_FIELD = 'assignees'
USER_MODEL = 'user'

# Prisma select / include entry that loads the ids of a record's assignees:
# the shape lib/authz.ts's RecordContext reads (`assignees: { id }[]`).
ASSIGNEES_ID_SELECT = 'assignees: { select: { id: true } }'


@dataclass(frozen=True)
class AssigneesRelation:
    """The `assignees` relation of one model, as raw SQL needs it.

    kind 'many-to-many': the implicit join table `join_table`; `user_column`
    holds the user id and `owner_column` the record id.
    kind 'one-to-many': the user row holds the record id in `user_fk`.
    """
    kind: str
    join_table: str | None = None
    user_column: str | None = None
    owner_column: str | None = None
    user_fk: str | None = None

    def sql_membership(self, row_id_sql: str) -> str:
        """SQL condition: the row whose id is `row_id_sql` lists the user bound as
        `${ userId }` among its assignees. Ready for a `Prisma.sql` template."""
        if self.kind == 'many-to-many':
            return (f'{row_id_sql} IN (SELECT "{self.owner_column}" FROM "{self.join_table}" '
                    f'WHERE "{self.user_column}" = ${{ userId }})')
        return (f'{row_id_sql} IN (SELECT _au."{self.user_fk}" FROM "{USER_MODEL}" _au '
                f'WHERE _au.id = ${{ userId }})')


class AssigneesShapeError(ValueError):
    pass


def resolve_assignees_relation(model_name: str, prisma_models: dict) -> AssigneesRelation | None:
    """The `assignees` relation of `model_name`, or None when the model has no
    `assignees` field. Raises AssigneesShapeError when the field exists but is
    not a to-many relation to `user` that this module can follow."""
    model = (prisma_models or {}).get(model_name)
    if model is None:
        return None
    field = model.fields.get(ASSIGNEES_FIELD)
    if field is None:
        return None
    where = f"Model '{model_name}', field '{ASSIGNEES_FIELD}'"
    if field.prisma_type != USER_MODEL or not field.is_list:
        raise AssigneesShapeError(
            f"{where}: the Assignee role reads `{ASSIGNEES_FIELD}` as the users a record is assigned to, "
            f"so it must be a list relation to `{USER_MODEL}` (`{ASSIGNEES_FIELD} {USER_MODEL}[] @relation(...)`), "
            f"not `{field.prisma_type}{'[]' if field.is_list else ''}`. Rename the field if it means something else."
        )
    if model_name == USER_MODEL:
        raise AssigneesShapeError(
            f"{where}: a `{USER_MODEL}` row cannot have assignees (a relation from `{USER_MODEL}` to itself)."
        )
    user = prisma_models.get(USER_MODEL)
    back = [
        f for f in (user.fields.values() if user else [])
        if f.prisma_type == model_name and f.relation_name == field.relation_name
    ]
    if len(back) != 1:
        raise AssigneesShapeError(
            f"{where}: expected exactly one field of type `{model_name}` on `{USER_MODEL}` with the same "
            f"@relation name ({field.relation_name!r}), found {len(back)}. Name the relation on both sides."
        )
    other = back[0]
    if other.is_list:
        # Implicit many-to-many. Prisma names the join table `_<relation name>`
        # (or `_<A>To<B>` without one) and puts the id of the model whose name
        # sorts first in column "A".
        first, second = sorted([model_name, USER_MODEL])
        join_table = f'_{field.relation_name}' if field.relation_name else f'_{first}To{second}'
        owner_column = 'A' if first == model_name else 'B'
        user_column = 'B' if owner_column == 'A' else 'A'
        return AssigneesRelation('many-to-many', join_table=join_table,
                                 user_column=user_column, owner_column=owner_column)
    if len(other.relation_fk_fields) != 1:
        raise AssigneesShapeError(
            f"{where}: the one-to-many back relation `{USER_MODEL}.{other.name}` must name one foreign key column "
            f"(`@relation(..., fields: [<column>], references: [id])`)."
        )
    return AssigneesRelation('one-to-many', user_fk=other.relation_fk_fields[0])


def assignees_errors(prisma_models: dict) -> list[str]:
    """Every model whose `assignees` field the Assignee role cannot use."""
    errors = []
    for name in sorted(prisma_models or {}):
        try:
            resolve_assignees_relation(name, prisma_models)
        except AssigneesShapeError as e:
            errors.append(str(e))
    return errors


def has_assignees(model_name: str, prisma_models: dict) -> bool:
    model = (prisma_models or {}).get(model_name)
    if model is None:
        return False
    field = model.fields.get(ASSIGNEES_FIELD)
    return bool(field and field.prisma_type == USER_MODEL and field.is_list and model_name != USER_MODEL)
