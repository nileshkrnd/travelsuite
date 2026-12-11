"use client";

import { useEffect, useMemo, useState } from "react";
import { Controller, useForm } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import { z } from "zod";
import { toast } from "sonner";
import type { LucideIcon } from "lucide-react";
import { Plus, MoreHorizontal, X, Search } from "lucide-react";
import { AccessGate } from "@/components/shared/AccessGate";
import { PageHeader } from "@/components/shared/PageHeader";
import { EmptyState } from "@/components/shared/EmptyState";
import { SortableTableHead, type SortDirection } from "@/components/shared/SortableTableHead";
import { Card } from "@/components/ui/card";
import { Table, TableHeader, TableBody, TableRow, TableHead, TableCell } from "@/components/ui/table";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { useSessionStore } from "@/lib/store/session.store";
import { useUsersStore } from "@/lib/store/users.store";
import { useTenantStore, isPlatformMode } from "@/lib/store/tenant.store";
import { resolveSessionCompanyKey } from "@/lib/session-company";
import { can, type ModuleKey } from "@/config/permissions";
import { SUPER_ADMIN_ROLE_ID } from "@/mock/data/roles";
import type { GlobalCodeLookup, RoleDef } from "@/types";

type PanelMode = "closed" | "create" | "edit" | "view";
type StatusFilter = "all" | "active" | "inactive";
type SortKey = "code" | "name" | "displayOrder" | "enumField";

export type GlobalCodeEnumField = {
  key: string;
  label: string;
  options: { value: string; label: string }[];
  defaultValue: string;
};

export type GlobalCodeMasterService<T extends GlobalCodeLookup> = {
  list: (options?: { activeOnly?: boolean; tenantId?: number; companyId?: number }) => Promise<T[]>;
  create: (input: {
    code: string;
    name: string;
    description?: string | null;
    displayOrder?: number;
    isActive?: boolean;
    createdBy: number;
    tenantId?: number;
    companyId?: number;
    extras?: Record<string, string | number | boolean | null>;
  }) => Promise<T>;
  update: (
    key: number,
    input: {
      code: string;
      name: string;
      description?: string | null;
      displayOrder?: number;
      isActive?: boolean;
      modifiedBy: number;
      extras?: Record<string, string | number | boolean | null>;
    }
  ) => Promise<T>;
  setActive: (key: number, isActive: boolean, modifiedBy: number) => Promise<T>;
  remove: (key: number) => Promise<void>;
  ApiError: new (message: string, status: number) => Error;
};

export type GlobalCodeMasterConfig<T extends GlobalCodeLookup> = {
  moduleKey: ModuleKey;
  title: string;
  description: string;
  entityLabel: string;
  codeLabel: string;
  nameLabel: string;
  codePlaceholder?: string;
  namePlaceholder?: string;
  icon: LucideIcon;
  addButtonLabel: string;
  service: GlobalCodeMasterService<T>;
  /** When true, list/create are scoped to the signed-in tenant + company. */
  scoped?: boolean;
  nameMax?: number;
  enumField?: GlobalCodeEnumField;
};

export function GlobalCodeMasterPage<T extends GlobalCodeLookup>({
  config,
}: {
  config: GlobalCodeMasterConfig<T>;
}) {
  return (
    <AccessGate module={config.moduleKey}>
      {(roleDef) => <MasterList roleDef={roleDef} config={config} />}
    </AccessGate>
  );
}

function useCodeSchema<T extends GlobalCodeLookup>(
  rows: T[],
  entityLabel: string,
  nameMax: number,
  currentKey?: number,
  enumField?: GlobalCodeEnumField
) {
  const enumValues = (enumField?.options.map((o) => o.value) ?? ["_"]) as [string, ...string[]];
  return z.object({
    code: z
      .string()
      .trim()
      .min(1, `${entityLabel} code is required`)
      .max(50, "Must be 50 characters or fewer")
      .refine(
        (value) =>
          !rows.some((r) => r.key !== currentKey && r.code.toLowerCase() === value.trim().toLowerCase()),
        `This ${entityLabel.toLowerCase()} code already exists`
      ),
    name: z
      .string()
      .trim()
      .min(1, `${entityLabel} name is required`)
      .max(nameMax, `Must be ${nameMax} characters or fewer`),
    description: z.string().trim().max(250).optional().or(z.literal("")),
    displayOrder: z.preprocess((v) => (v === "" || v == null ? 0 : Number(v)), z.number().int().min(0)),
    enumValue: enumField ? z.enum(enumValues) : z.string().optional(),
  });
}

function readEnumValue(row: GlobalCodeLookup, key: string | undefined): string {
  if (!key) return "";
  return String((row as unknown as Record<string, unknown>)[key] ?? "");
}

function enumLabel(enumField: GlobalCodeEnumField | undefined, value: string) {
  return enumField?.options.find((o) => o.value === value)?.label ?? value;
}

function MasterList<T extends GlobalCodeLookup>({
  roleDef,
  config,
}: {
  roleDef: RoleDef;
  config: GlobalCodeMasterConfig<T>;
}) {
  const user = useSessionStore((s) => s.user);
  const users = useUsersStore((s) => s.users);
  const activeTenantId = useTenantStore((s) => s.tenantId);
  const [rows, setRows] = useState<T[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [panelMode, setPanelMode] = useState<PanelMode>("closed");
  const [target, setTarget] = useState<T | undefined>();
  const [search, setSearch] = useState("");
  const [statusFilter, setStatusFilter] = useState<StatusFilter>("all");
  const [enumFilter, setEnumFilter] = useState("all");
  const [sortKey, setSortKey] = useState<SortKey | null>("displayOrder");
  const [sortDirection, setSortDirection] = useState<SortDirection>("asc");

  const canEdit = can(roleDef, config.moduleKey, "edit");
  const canCreate = can(roleDef, config.moduleKey, "create");
  const canDelete = can(roleDef, config.moduleKey, "delete");
  const actorKey = user ? (users.find((u) => u.id === user.id)?.userKey ?? user.userKey ?? 0) : 0;
  const Icon = config.icon;
  const isSuperAdmin = roleDef.id === SUPER_ADMIN_ROLE_ID;
  const platformMode = isSuperAdmin && isPlatformMode(activeTenantId);
  const scopeTenantId = config.scoped ? (platformMode ? 0 : (user?.tenantKey ?? 0)) : 0;
  const scopeCompanyId = config.scoped ? (resolveSessionCompanyKey(user) ?? 0) : 0;
  const scopeReady = !config.scoped || (scopeTenantId > 0 && scopeCompanyId > 0);

  useEffect(() => {
    let cancelled = false;
    if (config.scoped && !scopeReady) {
      setRows([]);
      setLoading(false);
      setLoadError(platformMode ? "Select a tenant workspace to manage this master." : "Missing tenant or company scope.");
      return;
    }
    setLoading(true);
    setLoadError(null);
    config.service
      .list(config.scoped ? { tenantId: scopeTenantId, companyId: scopeCompanyId } : undefined)
      .then((data) => {
        if (cancelled) return;
        setRows(data);
        setLoading(false);
      })
      .catch((err) => {
        if (cancelled) return;
        setLoadError(err instanceof config.service.ApiError ? err.message : "Failed to load");
        setLoading(false);
      });
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scopeTenantId, scopeCompanyId, scopeReady]);

  function toggleSort(key: SortKey) {
    if (sortKey === key) {
      setSortDirection((d) => (d === "asc" ? "desc" : "asc"));
    } else {
      setSortKey(key);
      setSortDirection("asc");
    }
  }

  const visible = useMemo(() => {
    const term = search.trim().toLowerCase();
    let result = rows;
    if (term) {
      result = result.filter((r) => {
        const enumValue = readEnumValue(r, config.enumField?.key);
        const enumText = enumLabel(config.enumField, enumValue);
        return (
          r.name.toLowerCase().includes(term) ||
          r.code.toLowerCase().includes(term) ||
          (r.description ?? "").toLowerCase().includes(term) ||
          enumValue.toLowerCase().includes(term) ||
          enumText.toLowerCase().includes(term)
        );
      });
    }
    if (statusFilter !== "all") {
      result = result.filter((r) => (statusFilter === "active" ? r.isActive : !r.isActive));
    }
    if (config.enumField && enumFilter !== "all") {
      result = result.filter((r) => readEnumValue(r, config.enumField?.key) === enumFilter);
    }
    if (sortKey) {
      result = [...result].sort((a, b) => {
        const av =
          sortKey === "displayOrder"
            ? a.displayOrder
            : sortKey === "enumField"
              ? readEnumValue(a, config.enumField?.key)
              : a[sortKey];
        const bv =
          sortKey === "displayOrder"
            ? b.displayOrder
            : sortKey === "enumField"
              ? readEnumValue(b, config.enumField?.key)
              : b[sortKey];
        const cmp = typeof av === "number" && typeof bv === "number" ? av - bv : String(av).localeCompare(String(bv));
        return sortDirection === "asc" ? cmp : -cmp;
      });
    }
    return result;
  }, [rows, search, statusFilter, enumFilter, sortKey, sortDirection, config.enumField]);

  function upsertLocal(row: T) {
    setRows((prev) => {
      const idx = prev.findIndex((r) => r.id === row.id);
      return idx === -1 ? [...prev, row] : prev.map((r, i) => (i === idx ? row : r));
    });
  }

  async function toggleActive(row: T) {
    if (!actorKey) {
      toast.error("Missing user key — sign in again.");
      return;
    }
    try {
      const saved = await config.service.setActive(row.key, !row.isActive, actorKey);
      upsertLocal(saved);
      toast.success(saved.isActive ? "Activated" : "Deactivated");
    } catch (error) {
      toast.error(error instanceof config.service.ApiError ? error.message : "Could not update status");
    }
  }

  async function removeRow(row: T) {
    try {
      await config.service.remove(row.key);
      setRows((prev) => prev.filter((r) => r.id !== row.id));
      toast.success(`${config.entityLabel} deleted`);
    } catch (error) {
      toast.error(
        error instanceof config.service.ApiError
          ? error.message
          : `Could not delete ${config.entityLabel.toLowerCase()}`
      );
    }
  }

  return (
    <div className="space-y-6 p-6">
      <PageHeader
        title={config.title}
        description={config.description}
        actions={
          canCreate && panelMode === "closed" ? (
            <Button
              onClick={() => {
                setTarget(undefined);
                setPanelMode("create");
              }}
            >
              <Plus className="h-4 w-4" />
              {config.addButtonLabel}
            </Button>
          ) : undefined
        }
      />

      {loadError && <p className="text-sm text-destructive">{loadError}</p>}
      {loading && <p className="text-sm text-muted-foreground">Loading {config.title.toLowerCase()}…</p>}

      {panelMode !== "closed" && (
        <MasterPanel
          mode={panelMode}
          row={target}
          rows={rows}
          actorKey={actorKey}
          scopeTenantId={scopeTenantId}
          scopeCompanyId={scopeCompanyId}
          config={config}
          onSaved={upsertLocal}
          onClose={() => {
            setPanelMode("closed");
            setTarget(undefined);
          }}
        />
      )}

      {rows.length > 0 && (
        <div className="flex flex-col gap-3 sm:flex-row sm:items-center">
          <div className="relative sm:w-64">
            <Search className="pointer-events-none absolute inset-y-0 start-3 my-auto h-4 w-4 text-muted-foreground" />
            <Input
              placeholder="Search code or name…"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              className="ps-9"
            />
          </div>
          <Select value={statusFilter} onValueChange={(value) => setStatusFilter((value as StatusFilter) ?? "all")}>
            <SelectTrigger className="w-40">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="all">All statuses</SelectItem>
              <SelectItem value="active">Active</SelectItem>
              <SelectItem value="inactive">Inactive</SelectItem>
            </SelectContent>
          </Select>
          {config.enumField && (
            <Select value={enumFilter} onValueChange={(value) => setEnumFilter(value ?? "all")}>
              <SelectTrigger className="w-44">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">All categories</SelectItem>
                {config.enumField.options.map((option) => (
                  <SelectItem key={option.value} value={option.value}>
                    {option.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          )}
        </div>
      )}

      <Card>
        {!loading && rows.length === 0 ? (
          <EmptyState
            icon={Icon}
            tone="primary"
            heading={`No ${config.title.toLowerCase()} yet`}
            description={`Add your first ${config.entityLabel.toLowerCase()}.`}
            size="compact"
          />
        ) : visible.length === 0 && !loading ? (
          <EmptyState
            icon={Search}
            tone="muted"
            heading={`No matching ${config.title.toLowerCase()}`}
            description="Try a different search term or status filter."
            size="compact"
          />
        ) : (
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead className="w-14">Sr. No</TableHead>
                <SortableTableHead sortKey="code" activeKey={sortKey} direction={sortDirection} onSort={toggleSort}>
                  Code
                </SortableTableHead>
                <SortableTableHead sortKey="name" activeKey={sortKey} direction={sortDirection} onSort={toggleSort}>
                  Name
                </SortableTableHead>
                {config.enumField && (
                  <SortableTableHead
                    sortKey="enumField"
                    activeKey={sortKey}
                    direction={sortDirection}
                    onSort={toggleSort}
                  >
                    {config.enumField.label}
                  </SortableTableHead>
                )}
                <SortableTableHead
                  sortKey="displayOrder"
                  activeKey={sortKey}
                  direction={sortDirection}
                  onSort={toggleSort}
                >
                  Order
                </SortableTableHead>
                <TableHead>Status</TableHead>
                <TableHead className="w-20 text-right">Actions</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {visible.map((row, index) => (
                <TableRow key={row.id}>
                  <TableCell className="text-muted-foreground">{index + 1}</TableCell>
                  <TableCell className="font-mono text-sm">{row.code}</TableCell>
                  <TableCell className="font-medium">{row.name}</TableCell>
                  {config.enumField && (
                    <TableCell>{enumLabel(config.enumField, readEnumValue(row, config.enumField.key))}</TableCell>
                  )}
                  <TableCell className="tabular-nums text-muted-foreground">{row.displayOrder}</TableCell>
                  <TableCell>
                    <Badge variant={row.isActive ? "default" : "secondary"}>
                      {row.isActive ? "active" : "inactive"}
                    </Badge>
                  </TableCell>
                  <TableCell className="text-right">
                    <DropdownMenu>
                      <DropdownMenuTrigger render={<Button variant="ghost" size="icon-sm" />}>
                        <MoreHorizontal className="h-4 w-4" />
                      </DropdownMenuTrigger>
                      <DropdownMenuContent align="end">
                        <DropdownMenuItem
                          onClick={() => {
                            setTarget(row);
                            setPanelMode("view");
                          }}
                        >
                          View
                        </DropdownMenuItem>
                        {canEdit && (
                          <>
                            <DropdownMenuItem
                              onClick={() => {
                                setTarget(row);
                                setPanelMode("edit");
                              }}
                            >
                              Edit
                            </DropdownMenuItem>
                            <DropdownMenuItem onClick={() => void toggleActive(row)}>
                              {row.isActive ? "Deactivate" : "Activate"}
                            </DropdownMenuItem>
                          </>
                        )}
                        {canDelete && (
                          <DropdownMenuItem onClick={() => void removeRow(row)}>Delete</DropdownMenuItem>
                        )}
                      </DropdownMenuContent>
                    </DropdownMenu>
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        )}
      </Card>
    </div>
  );
}

function MasterPanel<T extends GlobalCodeLookup>({
  mode,
  row,
  rows,
  actorKey,
  scopeTenantId,
  scopeCompanyId,
  config,
  onSaved,
  onClose,
}: {
  mode: Exclude<PanelMode, "closed">;
  row?: T;
  rows: T[];
  actorKey: number;
  scopeTenantId: number;
  scopeCompanyId: number;
  config: GlobalCodeMasterConfig<T>;
  onSaved: (row: T) => void;
  onClose: () => void;
}) {
  const isReadOnly = mode === "view";
  const schema = useCodeSchema(rows, config.entityLabel, config.nameMax ?? 100, row?.key, config.enumField);
  type FormInput = z.input<typeof schema>;
  type FormValues = z.output<typeof schema>;

  const {
    register,
    control,
    handleSubmit,
    formState: { errors, isSubmitting },
  } = useForm<FormInput, unknown, FormValues>({
    resolver: zodResolver(schema),
    values: {
      code: row?.code ?? "",
      name: row?.name ?? "",
      description: row?.description ?? "",
      displayOrder: row?.displayOrder ?? 0,
      enumValue: (row && config.enumField ? readEnumValue(row, config.enumField.key) : undefined) || config.enumField?.defaultValue,
    },
  });

  async function onSubmit(values: FormValues) {
    if (!actorKey) {
      toast.error("Missing user key — sign in again before saving.");
      return;
    }
    const extras =
      config.enumField && values.enumValue
        ? { [config.enumField.key]: values.enumValue }
        : undefined;
    const payload = {
      code: values.code.trim().toUpperCase(),
      name: values.name.trim(),
      description: values.description?.trim() || null,
      displayOrder: values.displayOrder,
      extras,
    };
    try {
      if (mode === "edit" && row) {
        const saved = await config.service.update(row.key, {
          ...payload,
          isActive: row.isActive,
          modifiedBy: actorKey,
        });
        onSaved(saved);
        toast.success(`${config.entityLabel} updated`);
      } else if (mode === "create") {
        const created = await config.service.create({
          ...payload,
          createdBy: actorKey,
          tenantId: config.scoped ? scopeTenantId : undefined,
          companyId: config.scoped ? scopeCompanyId : undefined,
        });
        onSaved(created);
        toast.success(`${config.entityLabel} created`);
      }
      onClose();
    } catch (error) {
      toast.error(
        error instanceof config.service.ApiError
          ? error.message
          : `Could not save ${config.entityLabel.toLowerCase()}`
      );
    }
  }

  return (
    <Card className="p-6">
      <div className="mb-4 flex items-start justify-between gap-4">
        <h2 className="text-base font-semibold">
          {mode === "create"
            ? `Add ${config.entityLabel.toLowerCase()}`
            : mode === "edit"
              ? `Edit ${config.entityLabel.toLowerCase()}`
              : `${config.entityLabel} details`}
        </h2>
        <Button type="button" variant="ghost" size="icon-sm" onClick={onClose} aria-label="Close">
          <X className="h-4 w-4" />
        </Button>
      </div>

      <form onSubmit={handleSubmit(onSubmit)} className="grid gap-4 sm:grid-cols-2" noValidate>
        <div className="space-y-2">
          <Label htmlFor="code" required>
            {config.codeLabel}
          </Label>
          <Input
            id="code"
            autoFocus={!isReadOnly}
            disabled={isReadOnly}
            className="uppercase"
            placeholder={config.codePlaceholder}
            aria-invalid={!!errors.code}
            {...register("code")}
          />
          {errors.code && <p className="text-sm text-destructive">{errors.code.message}</p>}
        </div>
        <div className="space-y-2">
          <Label htmlFor="name" required>
            {config.nameLabel}
          </Label>
          <Input
            id="name"
            disabled={isReadOnly}
            placeholder={config.namePlaceholder}
            aria-invalid={!!errors.name}
            {...register("name")}
          />
          {errors.name && <p className="text-sm text-destructive">{errors.name.message}</p>}
        </div>
        {config.enumField && (
          <div className="space-y-2">
            <Label required>{config.enumField.label}</Label>
            <Controller
              name="enumValue"
              control={control}
              render={({ field }) => (
                <Select value={field.value ?? config.enumField?.defaultValue} onValueChange={field.onChange} disabled={isReadOnly}>
                  <SelectTrigger className="w-full" aria-invalid={!!errors.enumValue}>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {config.enumField?.options.map((option) => (
                      <SelectItem key={option.value} value={option.value}>
                        {option.label}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              )}
            />
            {errors.enumValue && <p className="text-sm text-destructive">{errors.enumValue.message}</p>}
          </div>
        )}
        <div className="space-y-2">
          <Label htmlFor="displayOrder">Display order</Label>
          <Input id="displayOrder" type="number" disabled={isReadOnly} {...register("displayOrder")} />
          {errors.displayOrder && <p className="text-sm text-destructive">{errors.displayOrder.message}</p>}
        </div>
        <div className="space-y-2 sm:col-span-2">
          <Label htmlFor="description">Description</Label>
          <Textarea id="description" disabled={isReadOnly} rows={3} {...register("description")} />
          {errors.description && <p className="text-sm text-destructive">{errors.description.message}</p>}
        </div>

        {mode === "view" && row && (
          <div className="space-y-2 sm:col-span-2">
            <Label>Status</Label>
            <div>
              <Badge variant={row.isActive ? "default" : "secondary"}>
                {row.isActive ? "active" : "inactive"}
              </Badge>
            </div>
          </div>
        )}

        {!isReadOnly && (
          <div className="flex items-center gap-2 sm:col-span-2">
            <Button type="submit" disabled={isSubmitting}>
              {mode === "edit" ? "Save" : "Create"}
            </Button>
            <Button type="button" variant="outline" onClick={onClose}>
              Cancel
            </Button>
          </div>
        )}
      </form>
    </Card>
  );
}
