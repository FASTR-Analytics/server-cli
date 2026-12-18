export const POSTGRES_IMAGE = "postgres:17.4";
export const IMAGES_TO_PULL = ["timroberton/comb:wb-hmis-r-linux", POSTGRES_IMAGE, "dpage/pgadmin4", "valkey/valkey:8.0"];
export const SUBDIRECTORIES = ["databases", "runs", "exports", "assets", "valkey", "logs"];