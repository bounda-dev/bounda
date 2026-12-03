import type { Audit } from "./.bounda/types";

export const onPersonalDataAccess: Audit.OnPersonalDataAccess = ({ access, logger }) => {
  logger.info("personal data accessed", { ...access });
};

export const onHostRejection: Audit.OnHostRejection = ({ rejection, logger }) => {
  logger.info("request refused", { ...rejection });
};
