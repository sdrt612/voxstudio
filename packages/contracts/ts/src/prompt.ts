export type PromptCategory =
  | "script_segment"
  | "director_prompt"
  | "canvas_director"
  | "radio_rewrite"
  | "music_qa";

export type SkillCategory =
  | "seed_audio"
  | "radio_program"
  | "script"
  | "music"
  | "general";

export interface SystemPromptTemplate {
  prompt_key: string;
  title: string;
  category: PromptCategory;
  description: string;
  content: string;
  default_content: string;
  variables: string[];
  is_customized: boolean;
  updated_at: string;
}

export interface CreationSkill {
  skill_id: string;
  name: string;
  slug: string;
  category: SkillCategory;
  program_formats: string[];
  description: string;
  content_md: string;
  tags: string[];
  is_builtin: boolean;
  updated_at: string;
}

export interface QuickPromptTemplate {
  template_id: string;
  name: string;
  category: string;
  description: string;
  template_text: string;
  variables: string[];
  is_builtin: boolean;
}
