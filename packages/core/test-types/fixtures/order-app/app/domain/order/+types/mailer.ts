/* eslint-disable */
// biome-ignore-all lint: written by bounda generate
// biome-ignore-all format: written by bounda generate
// biome-ignore-all assist/source/organizeImports: written by bounda generate
import type * as core from "@bounda-dev/core";
import type * as generated from "../../../../.bounda/types.ts";

type Ports = { readonly mailer: generated.OrderPorts["mailer"] };

export declare namespace Port {
  type ReturnsPersonalData = core.ReturnsPersonalData<generated.OrderPorts["mailer"]>;
  type SendsPersonalData = core.SendsPersonalData;
  type Recipient = core.AppRecipientDeclaration;
  type OnPersonalDataForgottenArgs = core.RecipientForgottenArgs<Ports>;
  type OnProcessingRestrictedArgs = core.RecipientRestrictedArgs<Ports>;
  type OnProcessingRestrictionLiftAnnouncedArgs = core.RecipientLiftAnnouncedArgs<Ports>;
  type OnProcessingRestrictionLiftedArgs = core.RecipientLiftedArgs<Ports>;
  type OnPersonalDataRedactedArgs = core.RecipientRedactedArgs<Ports>;
  type OnTenantForgottenArgs = core.RecipientTenantForgottenArgs<Ports>;
}