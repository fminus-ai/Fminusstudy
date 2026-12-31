import type { Metadata } from "next";
import FMinusAI from "@/components/FMinusAI";

export const metadata: Metadata = {
  title: "Sign up",
  description: "Create your free F-Minus AI account — an AI tutor, flashcards, a calendar, and notes in one place. Free and nonprofit, built by students.",
  alternates: { canonical: "/signup" },
};

export default function SignUp() {
  return <FMinusAI initialAuth="signup" />;
}
