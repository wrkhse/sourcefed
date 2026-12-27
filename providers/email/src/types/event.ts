export interface EmailEvent {
  kind: "email";
  id: string;
  at: string;
  summary: string;
  body?: string;
  actionable: boolean;
}
