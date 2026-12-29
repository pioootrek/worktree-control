"use client";

import { Info } from "lucide-react";
import { useState } from "react";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { useI18n } from "@/i18n/provider";

export function AccessTokenForm({ problem, retiredLink, onSubmit }: {
  problem: "invalid" | "unavailable" | null;
  retiredLink: boolean;
  onSubmit: (token: string) => void;
}) {
  const { t } = useI18n();
  const [value, setValue] = useState("");
  // Once a typed token was refused, only that refusal matters.
  const linkNotice = retiredLink && problem !== "invalid";
  return <form className="space-y-4" onSubmit={event => {
    event.preventDefault();
    onSubmit(value);
    setValue("");
  }}>
    <h1 className="text-lg font-semibold">{t("access.title")}</h1>
    <p className="text-sm text-muted-foreground">{t("access.help")}</p>
    {linkNotice && <Alert id="access-retired-link" role="status" data-retired-link><Info aria-hidden /><AlertDescription>{t("access.retiredLink")}</AlertDescription></Alert>}
    {problem && <Alert variant="destructive"><AlertDescription>{t(`access.${problem}`)}</AlertDescription></Alert>}
    <Label htmlFor="access-token">{t("access.token")}</Label>
    <Input id="access-token" aria-describedby={linkNotice ? "access-retired-link" : undefined} type="password" value={value} onChange={event => setValue(event.target.value)} required autoComplete="off" autoFocus />
    <Button type="submit">{t("access.submit")}</Button>
  </form>;
}
