import { IsIn, IsString } from 'class-validator';

export class ToggleAccessCodeDto {
  @IsString()
  @IsIn(['active', 'disabled'])
  status!: 'active' | 'disabled';
}
