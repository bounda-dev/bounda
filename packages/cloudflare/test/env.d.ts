import type {
  Bare,
  CategorizedStore,
  EuKeeper,
  EuStore,
  FormerKeeper,
  FormerLedgerKeeper,
  Keeper,
  KeptForKeeper,
  KeptForStore,
  KeptKeeper,
  KeptStore,
  LawsStore,
  LedgerKeeper,
  LedgerMovedStore,
  MovedStore,
  OlderStore,
  ProcessStore,
  QuietStore,
  RefusedKeeper,
  RegionStore,
  RetainedStore,
  SlicedStore,
  SnapshotStore,
  Store,
  UnboundEuKeeper,
  UnboundEuStore,
  UnboundKeeper,
  UnboundSplitKeeper,
  WitnessedStore,
  WrappedStore,
} from "./test-worker.ts";

declare global {
  namespace Cloudflare {
    interface Env {
      readonly STORE: DurableObjectNamespace<InstanceType<typeof Store>>;
      readonly PROCESS_STORE: DurableObjectNamespace<InstanceType<typeof ProcessStore>>;
      readonly QUIET_STORE: DurableObjectNamespace<InstanceType<typeof QuietStore>>;
      readonly SLICED_STORE: DurableObjectNamespace<InstanceType<typeof SlicedStore>>;
      readonly REGION_STORE: DurableObjectNamespace<InstanceType<typeof RegionStore>>;
      readonly RETAINED_STORE: DurableObjectNamespace<InstanceType<typeof RetainedStore>>;
      readonly CATEGORIZED_STORE: DurableObjectNamespace<InstanceType<typeof CategorizedStore>>;
      readonly LAWS_STORE: DurableObjectNamespace<InstanceType<typeof LawsStore>>;
      readonly WRAPPED_STORE: DurableObjectNamespace<InstanceType<typeof WrappedStore>>;
      readonly SNAPSHOT_STORE: DurableObjectNamespace<InstanceType<typeof SnapshotStore>>;
      readonly WITNESSED_STORE: DurableObjectNamespace<InstanceType<typeof WitnessedStore>>;
      readonly TENANT_KEYS: KVNamespace;
      readonly BARE: DurableObjectNamespace<Bare>;
      readonly EU_STORE: DurableObjectNamespace<InstanceType<typeof EuStore>>;
      readonly UNBOUND_EU_STORE: DurableObjectNamespace<InstanceType<typeof UnboundEuStore>>;
      readonly KEEPER: DurableObjectNamespace<InstanceType<typeof Keeper>>;
      readonly EU_KEEPER: DurableObjectNamespace<InstanceType<typeof EuKeeper>>;
      readonly UNBOUND_EU_KEEPER: DurableObjectNamespace<InstanceType<typeof UnboundEuKeeper>>;
      readonly KEPT_KEEPER: DurableObjectNamespace<InstanceType<typeof KeptKeeper>>;
      readonly UNBOUND_SPLIT_KEEPER: DurableObjectNamespace<
        InstanceType<typeof UnboundSplitKeeper>
      >;
      readonly KEPT_STORE: DurableObjectNamespace<InstanceType<typeof KeptStore>>;
      readonly MOVED_STORE: DurableObjectNamespace<InstanceType<typeof MovedStore>>;
      readonly FORMER_KEEPER: DurableObjectNamespace<InstanceType<typeof FormerKeeper>>;
      readonly LEDGER_MOVED_STORE: DurableObjectNamespace<InstanceType<typeof LedgerMovedStore>>;
      readonly FORMER_LEDGER_KEEPER: DurableObjectNamespace<
        InstanceType<typeof FormerLedgerKeeper>
      >;
      readonly LEDGER_KEEPER: DurableObjectNamespace<InstanceType<typeof LedgerKeeper>>;
      readonly OLDER_STORE: DurableObjectNamespace<InstanceType<typeof OlderStore>>;
      readonly KEPT_FOR_STORE: DurableObjectNamespace<InstanceType<typeof KeptForStore>>;
      readonly KEPT_FOR_KEEPER: DurableObjectNamespace<InstanceType<typeof KeptForKeeper>>;
      readonly REFUSED_KEEPER: DurableObjectNamespace<InstanceType<typeof RefusedKeeper>>;
      readonly UNBOUND_KEEPER: DurableObjectNamespace<InstanceType<typeof UnboundKeeper>>;
      readonly STORE_REGION: string;
      readonly BOUNDA_MASTER_KEY: string;
    }
    interface GlobalProps {
      mainModule: typeof import("./test-worker.ts");
    }
  }
}
