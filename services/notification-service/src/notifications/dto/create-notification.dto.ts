import { IsString, IsOptional, IsEnum, MaxLength } from 'class-validator';

export enum NotificationType {
  INFO = 'INFO',
  SUCCESS = 'SUCCESS',
  WARNING = 'WARNING',
  ERROR = 'ERROR',
}

export enum NotificationChannel {
  EMAIL = 'EMAIL',
  IN_APP = 'IN_APP',
}

export class CreateNotificationDto {
  @IsString()
  userId: string;

  @IsEnum(NotificationType)
  type: NotificationType;

  @IsEnum(NotificationChannel)
  channel: NotificationChannel;

  @IsOptional()
  @IsString()
  subject?: string;

  @IsString()
  message: string;

  /**
   * Id of the event that caused this call, set by a caller that retries (the
   * queue worker). A second call with the same id creates no second
   * notification and returns the first one. Stored in `sourceEventId`.
   */
  @IsOptional()
  @IsString()
  @MaxLength(200)
  eventId?: string;
}
