import { IsBoolean, IsIn, IsOptional, IsString, MaxLength } from 'class-validator';
import type { RegistrationMode, UpdateSiteSettingsRequest } from '@shared/api.interface';

export class UpdateSiteSettingsDto implements UpdateSiteSettingsRequest {
  @IsOptional()
  @IsString()
  @MaxLength(100)
  siteName?: string;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  siteDescription?: string;

  @IsOptional()
  @IsString()
  @MaxLength(1000)
  siteLogoUrl?: string;

  @IsOptional()
  @IsBoolean()
  allowRegister?: boolean;

  @IsOptional()
  @IsBoolean()
  googleLoginEnabled?: boolean;

  @IsOptional()
  @IsString()
  @IsIn(['google_only', 'email_and_google'])
  registrationMode?: RegistrationMode;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  siteAnnouncement?: string;

  @IsOptional()
  @IsBoolean()
  contentModerationEnabled?: boolean;
}
