"use client";

import { zodResolver } from "@hookform/resolvers/zod";
import { useForm, type UseFormRegisterReturn } from "react-hook-form";

import { PrivacyNote } from "@/components/legal/PrivacyNote";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import {
  EMPTY_VISIT_FORM,
  MAX_VISIT_NOTE,
  visitSchema,
  type VisitFormValues,
} from "@/lib/validations/visit";

interface FieldProps {
  id: string;
  label: string;
  autoComplete: string;
  error: string | undefined;
  registration: UseFormRegisterReturn;
}

function TextField({
  id,
  label,
  autoComplete,
  error,
  registration,
}: FieldProps) {
  return (
    <div className="flex flex-col gap-1.5">
      <Label htmlFor={id}>{label}</Label>
      <Input
        id={id}
        autoComplete={autoComplete}
        aria-invalid={Boolean(error)}
        aria-describedby={error ? `${id}-error` : undefined}
        {...registration}
      />
      {error && (
        <p id={`${id}-error`} role="alert" className="text-xs text-destructive">
          {error}
        </p>
      )}
    </div>
  );
}

export interface VisitFormProps {
  pickedLabel: string | null;
  isSubmitting: boolean;
  isSignInNeeded: boolean;
  errorMessage: string | null;
  onSubmit: (values: VisitFormValues) => void;
}

export function VisitForm({
  pickedLabel,
  isSubmitting,
  isSignInNeeded,
  errorMessage,
  onSubmit,
}: VisitFormProps) {
  const {
    register,
    handleSubmit,
    formState: { errors },
  } = useForm<VisitFormValues>({
    resolver: zodResolver(visitSchema),
    defaultValues: EMPTY_VISIT_FORM,
  });

  return (
    <form
      noValidate
      onSubmit={handleSubmit(onSubmit)}
      className="flex flex-col gap-4 border-t border-ash pt-6"
    >
      {pickedLabel ? (
        <p className="text-[15px]">You are asking to come by {pickedLabel}.</p>
      ) : (
        <p className="text-[15px] text-muted-foreground">
          Pick a half hour above, then tell us who is coming.
        </p>
      )}
      <div className="grid gap-4 md:grid-cols-2">
        <TextField
          id="visit-name"
          label="Your name"
          autoComplete="name"
          error={errors.name?.message}
          registration={register("name")}
        />
        <TextField
          id="visit-phone"
          label="Phone"
          autoComplete="tel"
          error={errors.phone?.message}
          registration={register("phone")}
        />
      </div>
      <div className="flex flex-col gap-1.5">
        <Label htmlFor="visit-note">Anything we should know (optional)</Label>
        <Textarea
          id="visit-note"
          rows={3}
          maxLength={MAX_VISIT_NOTE}
          aria-invalid={Boolean(errors.note)}
          aria-describedby={errors.note ? "visit-note-error" : undefined}
          {...register("note")}
        />
        {errors.note?.message && (
          <p
            id="visit-note-error"
            role="alert"
            className="text-xs text-destructive"
          >
            {errors.note.message}
          </p>
        )}
      </div>
      <p role="alert" className="min-h-4 text-[13px] text-destructive">
        {errorMessage}
      </p>
      <Button
        type="submit"
        className="w-fit"
        disabled={isSubmitting || pickedLabel === null}
      >
        {isSubmitting ? "Sending…" : "Request the visit"}
      </Button>
      <p className="text-[13px] text-muted-foreground">
        {isSignInNeeded
          ? "You will be asked to sign in first. The studio approves each visit and emails you."
          : "The studio approves each visit and emails you."}
      </p>
      <PrivacyNote lead="We use your details to arrange your visit." />
    </form>
  );
}
