export type EmailSourceRecord = {
  type: "email";
  account: string;
  profile?: string;
  match?: string;
  exclude?: string;
};
