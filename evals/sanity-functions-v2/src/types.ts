export interface ArticleDoc {
  _id: string;
  _type: 'article';
  title?: string;
  wordCount?: number;
  channels?: string[];
  urgent?: boolean;
  digestDispatchedAt?: string;
  digestPriority?: 'high' | 'normal';
}

export type PolicyVerdict =
  | { approved: true; priority: 'high' | 'normal' }
  | { approved: false; reason: string };

export interface AlertPayload {
  articleId: string;
  title: string;
  channel: string;
  priority: 'high' | 'normal';
}
