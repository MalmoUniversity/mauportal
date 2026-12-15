import { ChangeDetectorRef, Component, OnInit } from '@angular/core';
import { CommonModule } from '@angular/common';
import { ActivatedRoute } from '@angular/router';
import type { AuthProvider } from '@mau-arkiv/shared';
import { AuthService } from '../../services/auth-service';
import { MatButtonModule } from '@angular/material/button';
import { MatCardModule } from '@angular/material/card';

@Component({
  selector: 'app-login',
  standalone: true,
  imports: [CommonModule, MatButtonModule, MatCardModule],
  templateUrl: './login-component.html',
  styleUrl: './login-component.scss'
})
export class LoginComponent implements OnInit {
  private returnUrl?: string;
  providers: AuthProvider[] = [];
  providersLoaded = false;

  constructor(
    private authService: AuthService,
    private route: ActivatedRoute,
    private cdr: ChangeDetectorRef
  ) {}

  ngOnInit(): void {
    // Get the returnUrl from query parameters
    this.route.queryParams.subscribe(params => {
      this.returnUrl = params['returnUrl'];
    });

    this.authService.getProviders().subscribe(providers => {
      console.log('Available auth providers:', providers);
      this.providers = providers;
      this.providersLoaded = true;
      this.cdr.detectChanges();
    });

    console.log('LoginComponent initialized. Return URL:', this.returnUrl);
  }

  login(providerId: string): void {
    this.authService.login(providerId, this.returnUrl);
  }
}
